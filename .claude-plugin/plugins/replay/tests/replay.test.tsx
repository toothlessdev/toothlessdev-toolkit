import { expect, test } from "claude-code/testing";

const PANE = {
    plugin: "replay",
    component: "Pane",
    requestId: "replay",
    props: {
        title: "Replay",
        isFocused: true,
        bodyColumns: 80,
        placement: "dock",
        scroll: { offset: 0, bodyRows: 30 },
        view: {},
    },
} as const;

test("a successful edit is drawn as a diff and opens in VS Code", async ($, on) => {
    const files: Record<string, string> = { "/repo/a.ts": "one\ntwo\nthree\n" };
    const commands: string[][] = [];
    on("fs.exists", (_, e) => ({ value: e.path in files }));
    on("fs.read", (_, e) => ({ value: files[e.path]! }));
    on("fs.write", (_, e) => {
        files[e.path] = e.text;
        return { value: undefined };
    });
    on("clock.sleep", () => ({ value: undefined }));
    let stoppedLauncherChecks = 0;
    on("process.run", (_, e) => {
        commands.push([...e.argv]);
        const isLauncherStillRunning =
            e.argv[0] === "pgrep" && stoppedLauncherChecks++ === 0;
        return {
            value: {
                exitCode: e.argv[0] === "pgrep" && !isLauncherStillRunning ? 1 : 0,
                stdout: "/tmp/snapshots\n",
                stderr: "",
                isStdoutTruncated: false,
                isStderrTruncated: false,
            },
        };
    });
    on("tool.call", () => {
        files["/repo/a.ts"] = "one\nTWO\nthree\n";
        return { result: {} };
    });
    on("turn.complete", () => ({ text: "" }));

    await $.tool.call({
        tool: "Edit",
        file_path: "/repo/a.ts",
        old_string: "two",
        new_string: "TWO",
    });
    await $.turn.complete({ answer: "" } as never);
    const ui = await $.ui.mount({ ...PANE, surface: "desktop" });

    const code = await ui.find({ type: "Code" });
    expect(code?.props.source).toBe(
        "@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three",
    );

    await ui.press({ key: "vscode" });
    const launchIndex = commands.findIndex((argv) => argv[0] === "code");
    expect(commands[launchIndex]).toEqual([
        "code",
        "--diff",
        "/tmp/snapshots/1/1/before/a.ts",
        "/tmp/snapshots/1/1/after/a.ts",
    ]);
    const launcherPattern = "--diff .*/tmp/snapshots/1/1/after/a\\.ts";
    const resumeLauncher = ["pkill", "-CONT", "-f", "--", launcherPattern];
    const findLauncher = ["pgrep", "-f", "--", launcherPattern];
    expect(commands.slice(launchIndex + 1)).toEqual([
        resumeLauncher,
        findLauncher,
        resumeLauncher,
        findLauncher,
    ]);
    expect(files["/tmp/snapshots/1/1/before/a.ts"]).toBe("one\ntwo\nthree\n");
    await ui.unmount();
});

test("a denied edit is not recorded", async ($, on) => {
    let content = "before\n";
    on("fs.exists", () => ({ value: true }));
    on("fs.read", () => ({ value: content }));
    on("tool.call", () => {
        content = "after\n";
        return { deny: "no" };
    });
    on("turn.complete", () => ({ text: "" }));

    await $.tool.call({
        tool: "Edit",
        file_path: "/repo/a.ts",
        old_string: "same",
        new_string: "other",
    });
    await $.turn.complete({ answer: "" } as never);
    const ui = await $.ui.mount({ ...PANE, surface: "desktop" });

    expect(await ui.find({ type: "Code" })).toBeUndefined();
    await ui.unmount();
});

test("files a shell command changes are recorded from git status", async ($, on) => {
    const files: Record<string, string> = {
        "/repo/a.ts": "one\n",
        "/repo/dirty.ts": "dirty\n",
    };
    let status = " M dirty.ts\0";
    const written: Record<string, string> = {};
    const result = (stdout: string, exitCode = 0) => ({
        value: {
            exitCode,
            stdout,
            stderr: "",
            isStdoutTruncated: false,
            isStderrTruncated: false,
        },
    });
    on("fs.exists", (_, e) => ({ value: e.path in files }));
    on("fs.read", (_, e) => ({ value: files[e.path]! }));
    on("fs.write", (_, e) => {
        written[e.path] = e.text;
        return { value: undefined };
    });
    on("process.run", (_, e) => {
        const argv = e.argv.join(" ");
        if (argv === "git -C . rev-parse --show-toplevel") return result("/repo\n");
        if (argv.includes(" status ")) return result(status);
        if (argv.endsWith("show HEAD:a.ts")) return result("one\n");
        if (argv.endsWith("show HEAD:new.ts")) return result("", 128);
        if (e.argv[0] === "pgrep") return result("", 1);
        return result("/tmp/snapshots\n");
    });
    on("tool.call", () => {
        files["/repo/a.ts"] = "ONE\n";
        files["/repo/new.ts"] = "new\n";
        status = " M a.ts\0 M dirty.ts\0?? new.ts\0";
        return { result: { stdout: "", stderr: "" } };
    });
    on("turn.complete", () => ({ text: "" }));

    await $.tool.call({ tool: "Bash", command: "sed -i '' s/one/ONE/ a.ts" });
    await $.turn.complete({ answer: "" } as never);
    const replayed = await $.command.run({ command: "replay", args: "" } as never);

    expect(replayed.text).toBe("파일 수정 2건");
    expect(written["/tmp/snapshots/1/1/before/a.ts"]).toBe("one\n");
    expect(written["/tmp/snapshots/1/1/after/a.ts"]).toBe("ONE\n");
    expect(written["/tmp/snapshots/1/2/before/new.ts"]).toBe("");
    expect(written["/tmp/snapshots/1/2/after/new.ts"]).toBe("new\n");
});

test("a repository named by path is watched when the session folder is not one", async ($, on) => {
    const files: Record<string, string> = { "/work/app/config.yml": "a: 1\n" };
    let status = "";
    const result = (stdout: string, exitCode = 0) => ({
        value: {
            exitCode,
            stdout,
            stderr: "",
            isStdoutTruncated: false,
            isStderrTruncated: false,
        },
    });
    on("fs.exists", (_, e) => ({ value: e.path in files }));
    on("fs.read", (_, e) => ({ value: files[e.path]! }));
    on("process.run", (_, e) => {
        const argv = e.argv.join(" ");
        if (argv === "git -C /work/app/config.yml rev-parse --show-toplevel")
            return result("", 128);
        if (argv === "git -C /work/app rev-parse --show-toplevel")
            return result("/work/app\n");
        if (argv.endsWith("rev-parse --show-toplevel")) return result("", 128);
        if (argv.includes(" status ")) return result(status);
        if (argv.endsWith("show HEAD:config.yml")) return result("a: 1\n");
        return result("/tmp/snapshots\n");
    });
    on("tool.call", () => {
        files["/work/app/config.yml"] = "a: 2\n";
        status = " M config.yml\0";
        return { result: { stdout: "", stderr: "" } };
    });
    on("turn.complete", () => ({ text: "" }));

    await $.tool.call({
        tool: "Bash",
        command: "python3 - /work/app/config.yml <<'EOF'\nEOF",
    });
    await $.turn.complete({ answer: "" } as never);
    const ui = await $.ui.mount({ ...PANE, surface: "desktop" });

    const code = await ui.find({ type: "Code" });
    expect(code?.props.source).toBe("@@ -1,1 +1,1 @@\n-a: 1\n+a: 2");
    await ui.unmount();
});

test("/replay opens one VS Code diff per file", async ($, on) => {
    let content = "first\n";
    const written: Record<string, string> = {};
    const diffs: string[][] = [];
    on("fs.exists", () => ({ value: true }));
    on("fs.read", () => ({ value: content }));
    on("fs.write", (_, e) => {
        written[e.path] = e.text;
        return { value: undefined };
    });
    on("process.run", (_, e) => {
        if (e.argv[0] === "code") diffs.push([...e.argv]);
        return {
            value: {
                exitCode: e.argv[0] === "pgrep" ? 1 : 0,
                stdout: "/tmp/snapshots\n",
                stderr: "",
                isStdoutTruncated: false,
                isStderrTruncated: false,
            },
        };
    });
    on("tool.call", (_, e) => {
        content = (e as unknown as { new_string: string }).new_string;
        return { result: {} };
    });
    on("turn.complete", () => ({ text: "" }));

    for (const next of ["second\n", "third\n"])
        await $.tool.call({
            tool: "Edit",
            file_path: "/repo/a.ts",
            old_string: content,
            new_string: next,
        });
    await $.turn.complete({ answer: "" } as never);
    await $.command.run({ command: "replay", args: "" } as never);

    expect(diffs.length).toBe(1);
    expect(written["/tmp/snapshots/1/1/before/a.ts"]).toBe("first\n");
    expect(written["/tmp/snapshots/1/1/after/a.ts"]).toBe("third\n");
});
