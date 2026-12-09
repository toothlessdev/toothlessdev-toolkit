import type { EngineInterface, Register } from "claude-code";

import { diffLines, toUnifiedHunks } from "./diff";

const PANE_ID = "replay";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

type Step = { tool: string; path: string; before: string; after: string };

const state = {
    pending: [] as Step[],
    steps: [] as Step[],
    turn: 0,
    current: 0,
    isOpen: false,
    snapshotDirectory: "",
};

const readIfPresent = async (
    $: EngineInterface,
    path: string,
): Promise<string> => ((await $.fs.exists(path)) ? await $.fs.read(path) : "");

type ChangedFilesSnapshot = {
    root: string;
    contentByPath: Map<string, string | undefined>;
};

const runGit = async ($: EngineInterface, args: string[]) => {
    const ran = await $.process.run(["git", ...args]);
    if (ran.exitCode !== 0 || ran.isStdoutTruncated) return undefined;
    return ran.stdout;
};

const changedPathsIn = (porcelainZ: string): string[] => {
    const entries = porcelainZ.split("\0");
    const paths: string[] = [];
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!;
        if (entry.length < 4) continue;

        paths.push(entry.slice(3));
        const isRenameOrCopy = /[RC]/.test(entry.slice(0, 2));
        if (isRenameOrCopy) index++;
    }
    return paths;
};

const MAX_PATHS_PER_COMMAND = 20;
const SESSION_DIRECTORY = ".";
const repositoryRootByDirectory = new Map<string, string>();

// The session folder may hold several repositories without being one, so the
// command's own absolute paths name the repositories it can change.
const directoriesNamedIn = (command: string): string[] => {
    const absolutePaths = [
        ...command.matchAll(/(?:^|[\s='"(:])(\/[^\s'"`;&|()<>$]+)/g),
    ].map((match) => match[1]!);
    return [SESSION_DIRECTORY, ...new Set(absolutePaths)].slice(
        0,
        MAX_PATHS_PER_COMMAND,
    );
};

const repositoryRootOf = async (
    $: EngineInterface,
    directory: string,
): Promise<string | undefined> => {
    const cached = repositoryRootByDirectory.get(directory);
    if (cached) return cached;

    const isSessionDirectory = directory === SESSION_DIRECTORY;
    const parent = directory.slice(0, directory.lastIndexOf("/")) || "/";
    const root = (
        (await runGit($, ["-C", directory, "rev-parse", "--show-toplevel"])) ??
        (isSessionDirectory
            ? undefined
            : await runGit($, ["-C", parent, "rev-parse", "--show-toplevel"]))
    )?.trim();

    // The session folder moves with `cd`, and a missing path may appear later.
    if (root && !isSessionDirectory) repositoryRootByDirectory.set(directory, root);
    return root;
};

const repositoryRootsNamedIn = async (
    $: EngineInterface,
    command: string,
): Promise<string[]> => {
    const roots = new Set<string>();
    for (const directory of directoriesNamedIn(command)) {
        const root = await repositoryRootOf($, directory);
        if (root) roots.add(root);
    }
    return [...roots];
};

const snapshotChangedFiles = async (
    $: EngineInterface,
    root: string,
): Promise<ChangedFilesSnapshot | undefined> => {
    const status = await runGit($, [
        "-C",
        root,
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
    ]);
    if (status === undefined) return undefined;

    const contentByPath = new Map<string, string | undefined>();
    for (const path of changedPathsIn(status))
        contentByPath.set(
            path,
            await readIfPresent($, `${root}/${path}`).catch(() => undefined),
        );

    return { root, contentByPath };
};

// A path git cannot show from HEAD did not exist there, so it starts empty.
const committedContent = async (
    $: EngineInterface,
    root: string,
    path: string,
): Promise<string> =>
    (await runGit($, ["-C", root, "show", `HEAD:${path}`])) ?? "";

// A path missing from one snapshot was clean then, so its content was HEAD's.
const shellEditsBetween = async (
    $: EngineInterface,
    before: ChangedFilesSnapshot,
    after: ChangedFilesSnapshot,
): Promise<Step[]> => {
    const paths = new Set([
        ...before.contentByPath.keys(),
        ...after.contentByPath.keys(),
    ]);
    const steps: Step[] = [];
    for (const path of paths) {
        const beforeContent = before.contentByPath.has(path)
            ? before.contentByPath.get(path)
            : await committedContent($, before.root, path);
        const afterContent = after.contentByPath.has(path)
            ? after.contentByPath.get(path)
            : await committedContent($, after.root, path);
        if (beforeContent === undefined || afterContent === undefined) continue;
        if (beforeContent === afterContent) continue;

        steps.push({
            tool: "Bash",
            path: `${after.root}/${path}`,
            before: beforeContent,
            after: afterContent,
        });
    }
    return steps;
};

const snapshotRepositoriesNamedIn = async (
    $: EngineInterface,
    command: string,
): Promise<ChangedFilesSnapshot[]> => {
    const snapshots: ChangedFilesSnapshot[] = [];
    for (const root of await repositoryRootsNamedIn($, command)) {
        const snapshot = await snapshotChangedFiles($, root);
        if (snapshot) snapshots.push(snapshot);
    }
    return snapshots;
};

const recordShellEdits = async (
    $: EngineInterface,
    snapshotsBefore: ChangedFilesSnapshot[],
) => {
    for (const before of snapshotsBefore) {
        const after = await snapshotChangedFiles($, before.root);
        if (after)
            state.pending.push(...(await shellEditsBetween($, before, after)));
    }
};

const RESUME_ATTEMPTS = 10;
const RESUME_INTERVAL_MS = 300;

const escapeRegExp = (text: string) =>
    text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// On a managed Mac the second VS Code instance that carries `--diff` to the
// running one can be stopped (state T) right after it starts, and then no
// window opens. Resuming it until it exits lets it hand the diff over.
const resumeStoppedDiffLauncher = async (
    $: EngineInterface,
    afterFile: string,
) => {
    const launcherPattern = `--diff .*${escapeRegExp(afterFile)}`;
    for (let attempt = 0; attempt < RESUME_ATTEMPTS; attempt++) {
        await $.process.run(["pkill", "-CONT", "-f", "--", launcherPattern]);
        const running = await $.process.run([
            "pgrep",
            "-f",
            "--",
            launcherPattern,
        ]);
        if (running.exitCode !== 0) return;

        await $.clock.sleep(RESUME_INTERVAL_MS);
    }
};

const openInVsCode = async ($: EngineInterface, step: Step, index: number) => {
    try {
        if (!state.snapshotDirectory) {
            const made = await $.process.run(["mktemp", "-d", "-t", "replay"]);
            state.snapshotDirectory = made.stdout.trim();
        }

        const name = step.path.split("/").pop();
        const beforeFile = `${state.snapshotDirectory}/${state.turn}/${index + 1}/before/${name}`;
        const afterFile = `${state.snapshotDirectory}/${state.turn}/${index + 1}/after/${name}`;
        await $.fs.write(beforeFile, step.before);
        await $.fs.write(afterFile, step.after);

        const diffArguments = ["--diff", beforeFile, afterFile];
        const viaCli = await $.process
            .run(["code", ...diffArguments])
            .catch(() => undefined);
        if (viaCli?.exitCode === 0) {
            await resumeStoppedDiffLauncher($, afterFile);
            return;
        }

        const viaApp = await $.process.run([
            "open",
            "-na",
            "Visual Studio Code",
            "--args",
            ...diffArguments,
        ]);
        if (viaApp.exitCode !== 0) {
            $.ui.toast(`VS Code 를 열지 못했습니다: ${viaApp.stderr}`);
            return;
        }

        await resumeStoppedDiffLauncher($, afterFile);
    } catch (error) {
        $.ui.toast(`VS Code 를 열지 못했습니다: ${String(error)}`);
    }
};

const openPane = async ($: EngineInterface) => {
    state.current = 0;
    state.isOpen = true;
    $.ui.invalidate("ui.render");
    const { isPlaced } = await $.ui.open({
        id: PANE_ID,
        title: "Replay",
        focus: true,
        closeOnEscape: true,
    });
    if (isPlaced) return;

    state.isOpen = false;
    $.ui.invalidate("ui.render");
    $.ui.toast("패널을 띄울 수 없습니다. VS Code 로 보기를 사용합니다.");
};

const changesPerFile = () => {
    const byPath = new Map<string, Step>();
    for (const step of state.steps)
        byPath.set(step.path, {
            ...step,
            before: byPath.get(step.path)?.before ?? step.before,
        });

    return [...byPath.values()].filter((file) => file.before !== file.after);
};

const openChangedFilesInVsCode = async ($: EngineInterface) => {
    for (const [index, file] of changesPerFile().entries())
        await openInVsCode($, file, index);
};

export const register: Register = (on) => {
    on("session.start", async ($, e, next) => {
        const started = await next(e);
        await $.command.register({
            name: "replay",
            description:
                "직전 턴의 파일 수정을 VS Code diff 로 엽니다. /replay panel 은 패널로 봅니다",
        });
        return started;
    });

    on("command.run", { command: "replay" }, async ($, e) => {
        if (!state.steps.length)
            return { text: "직전 턴에 파일 수정이 없습니다." };

        if (e.args.trim() === "panel") await openPane($);
        else await openChangedFilesInVsCode($);

        return { text: `파일 수정 ${state.steps.length}건` };
    });

    on("tool.call", async ($, e, next) => {
        if (e.tool === "Bash") {
            const snapshotsBefore = await snapshotRepositoriesNamedIn(
                $,
                e.command,
            ).catch(() => []);
            const ran = await next(e);
            if (ran.deny === undefined)
                await recordShellEdits($, snapshotsBefore).catch(() => undefined);
            return ran;
        }

        const path = (e as { file_path?: string }).file_path;
        if (!EDIT_TOOLS.has(e.tool) || !path) return next(e);

        const before = await readIfPresent($, path).catch(() => undefined);
        const ran = await next(e);
        if (before === undefined || ran.deny !== undefined || ran.isError)
            return ran;

        const after = await readIfPresent($, path).catch(() => before);
        if (after !== before)
            state.pending.push({ tool: e.tool, path, before, after });

        return ran;
    }).catch(($, e, next) => next(e));

    on("turn.start", ($, e, next) => {
        if (!e.agentId) state.pending = [];
        return next(e);
    });

    on("turn.complete", async ($, e, next) => {
        const completed = await next(e);
        if (e.agentId || !state.pending.length) return completed;

        state.turn += 1;
        state.steps = state.pending;
        state.pending = [];
        state.current = 0;
        $.ui.invalidate("ui.render");

        return completed;
    });

    on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
        if (!state.steps.length || state.isOpen) return next(e);
        const { Box, Text, Button } = $.ui.resolve(e);

        return (
            <Box flexDirection="row" gap={2} paddingX={1}>
                <Text bold>파일 수정 {state.steps.length}건</Text>
                <Button
                    key="open-all"
                    label="VS Code 로 보기"
                    hotkey="r"
                    onPress={() => openChangedFilesInVsCode($)}
                />
                <Button
                    key="open"
                    label="패널로 보기"
                    onPress={() => openPane($)}
                />
            </Box>
        );
    });

    on("ui.render", { component: "Pane", requestId: PANE_ID }, ($, e) => {
        const { Box, Text, Button, Code } = $.ui.resolve(e);
        const step = state.steps[state.current];
        if (!step) return <Text dimColor>직전 턴에 파일 수정이 없습니다.</Text>;

        const lines = diffLines(step.before, step.after);
        const { source, hidden } = toUnifiedHunks(lines);
        const addedCount = lines.filter((line) => line.op === "+").length;
        const removedCount = lines.filter((line) => line.op === "-").length;
        const show = (index: number) => {
            state.current = (index + state.steps.length) % state.steps.length;
            $.ui.invalidate("ui.render");
        };

        return (
            <Box flexDirection="column" paddingX={1}>
                <Box flexDirection="row" gap={2}>
                    <Text bold>
                        {state.current + 1} / {state.steps.length}
                    </Text>
                    <Text bold wrap="truncate-start">
                        {step.path.split("/").slice(-3).join("/")}
                    </Text>
                    <Text color="green">+{addedCount}</Text>
                    <Text color="red">-{removedCount}</Text>
                </Box>
                <Box flexDirection="row" gap={2} marginBottom={1}>
                    <Button
                        key="previous"
                        label="◀ 이전"
                        hotkey="p"
                        onPress={() => show(state.current - 1)}
                    />
                    <Button
                        key="next"
                        label="다음 ▶"
                        hotkey="n"
                        autoFocus
                        onPress={() => show(state.current + 1)}
                    />
                    <Button
                        key="vscode"
                        label="VS Code 로 열기"
                        hotkey="o"
                        onPress={() => openInVsCode($, step, state.current)}
                    />
                </Box>
                <Code source={source} format="diff" path={step.path} />
                {hidden > 0 && (
                    <Text dimColor>
                        … {hidden}줄 더 있습니다. VS Code 로 열어 확인합니다.
                    </Text>
                )}
            </Box>
        );
    });

    on("ui.close", ($, e, next) => {
        if (e.id === PANE_ID) {
            state.isOpen = false;
            $.ui.invalidate("ui.render");
        }
        return next(e);
    });
};
