export type Line = { op: " " | "+" | "-"; text: string };

const CONTEXT_LINES = 3;
const MAX_COMPARED_CELLS = 4_000_000;
const MAX_DRAWN_LINES = 400;
const MAX_DRAWN_WIDTH = 200;

const splitLines = (text: string) =>
    text === "" ? [] : text.replace(/\n$/, "").split("\n");

const removed = (text: string): Line => ({ op: "-", text });
const added = (text: string): Line => ({ op: "+", text });
const kept = (text: string): Line => ({ op: " ", text });

function diffMiddle(before: string[], after: string[]): Line[] {
    const rows = before.length;
    const columns = after.length;
    if (rows * columns > MAX_COMPARED_CELLS)
        return [...before.map(removed), ...after.map(added)];

    const common = Array.from(
        { length: rows + 1 },
        () => new Uint32Array(columns + 1),
    );
    for (let i = rows - 1; i >= 0; i--) {
        for (let j = columns - 1; j >= 0; j--) {
            common[i]![j] =
                before[i] === after[j]
                    ? common[i + 1]![j + 1]! + 1
                    : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
        }
    }

    const lines: Line[] = [];
    let i = 0;
    let j = 0;
    while (i < rows && j < columns) {
        if (before[i] === after[j]) {
            lines.push(kept(before[i]!));
            i++;
            j++;
        } else if (common[i + 1]![j]! >= common[i]![j + 1]!) {
            lines.push(removed(before[i++]!));
        } else {
            lines.push(added(after[j++]!));
        }
    }

    return [
        ...lines,
        ...before.slice(i).map(removed),
        ...after.slice(j).map(added),
    ];
}

export function diffLines(beforeText: string, afterText: string): Line[] {
    const before = splitLines(beforeText);
    const after = splitLines(afterText);

    let head = 0;
    while (
        head < before.length &&
        head < after.length &&
        before[head] === after[head]
    )
        head++;

    let tail = 0;
    while (
        tail < before.length - head &&
        tail < after.length - head &&
        before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
        tail++;
    }

    return [
        ...before.slice(0, head).map(kept),
        ...diffMiddle(
            before.slice(head, before.length - tail),
            after.slice(head, after.length - tail),
        ),
        ...before.slice(before.length - tail).map(kept),
    ];
}

const printable = (text: string) =>
    text
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
        .slice(0, MAX_DRAWN_WIDTH);

export function toUnifiedHunks(lines: Line[]) {
    const isShown = lines.map(() => false);
    lines.forEach((line, index) => {
        if (line.op === " ") return;
        const end = Math.min(lines.length - 1, index + CONTEXT_LINES);
        for (let k = Math.max(0, index - CONTEXT_LINES); k <= end; k++)
            isShown[k] = true;
    });

    const hunks: { oldStart: number; newStart: number; lines: Line[] }[] = [];
    let oldLine = 1;
    let newLine = 1;
    let drawn = 0;
    let hidden = 0;
    lines.forEach((line, index) => {
        if (isShown[index] && drawn < MAX_DRAWN_LINES) {
            if (!isShown[index - 1])
                hunks.push({ oldStart: oldLine, newStart: newLine, lines: [] });
            hunks[hunks.length - 1]!.lines.push(line);
            drawn++;
        } else if (isShown[index]) {
            hidden++;
        }
        if (line.op !== "+") oldLine++;
        if (line.op !== "-") newLine++;
    });

    const source = hunks
        .map((hunk) => {
            const oldCount = hunk.lines.filter(
                (line) => line.op !== "+",
            ).length;
            const newCount = hunk.lines.filter(
                (line) => line.op !== "-",
            ).length;
            const header = `@@ -${oldCount ? hunk.oldStart : hunk.oldStart - 1},${oldCount} +${newCount ? hunk.newStart : hunk.newStart - 1},${newCount} @@`;
            return [
                header,
                ...hunk.lines.map((line) => line.op + printable(line.text)),
            ].join("\n");
        })
        .join("\n");

    return { source, hidden };
}
