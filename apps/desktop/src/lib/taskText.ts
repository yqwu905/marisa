// Store links inline so task text survives the existing task and note APIs.
export type TaskLinkKind = "session" | "server" | "task" | "experiment";

export function taskLink(kind: TaskLinkKind, id: string, label: string) {
  const name = label.replace(/[\r\n]+/g, " ").replace(/[\\\]]/g, "\\$&");
  return `@[${name}](${kind}:${encodeURIComponent(id).replace(/\)/g, "%29")})`;
}

export function parseTaskText(raw: string) {
  const links: {
    kind: TaskLinkKind;
    id: string;
    start: number;
    end: number;
    raw: string;
  }[] = [];
  let removed = 0;
  const text = raw.replace(
    /@\[((?:\\.|[^\]\\\r\n])*)\]\((session|server|task|experiment):([^\s)]+)\)/g,
    (
      token,
      name: string,
      kind: TaskLinkKind,
      encoded: string,
      index: number
    ) => {
      let id: string;
      try {
        id = decodeURIComponent(encoded);
      } catch {
        return token;
      }
      const label = "@" + name.replace(/\\([\\\]])/g, "$1");
      const start = index - removed;
      removed += token.length - label.length;
      links.push({ kind, id, start, end: start + label.length, raw: token });
      return label;
    }
  );
  return { text, links };
}

// Retain IDs on either side of an edit. Editing a label turns it into plain text.
export function editTaskText(
  value: ReturnType<typeof parseTaskText>,
  start: number,
  end: number,
  insert: string
) {
  const { text, links } = value;
  function slice(from: number, to: number) {
    let out = "";
    for (const link of links) {
      if (link.start < from || link.end > to) continue;
      out += text.slice(from, link.start) + link.raw;
      from = link.end;
    }
    return out + text.slice(from, to);
  }
  return slice(0, start) + insert + slice(end, text.length);
}

export function updateTaskText(
  value: ReturnType<typeof parseTaskText>,
  next: string,
  caret: number
) {
  const prev = value.text;
  let start = 0;
  while (start < caret && prev[start] === next[start]) start++;
  let suffix = 0;
  while (
    suffix < next.length - start &&
    suffix < prev.length - start &&
    prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  )
    suffix++;
  return editTaskText(
    value,
    start,
    prev.length - suffix,
    next.slice(start, next.length - suffix)
  );
}
