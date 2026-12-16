import { GatewayError } from "../security/guard.js";

function iniLine(line: string) {
  const commentIndex = line.search(/[;#]/);
  const content = commentIndex === -1 ? line : line.slice(0, commentIndex);
  const comment = commentIndex === -1 ? "" : line.slice(commentIndex);
  const section = /^\[([^\]]+)\]$/.exec(content.trim())?.[1]?.trim().toLowerCase();
  const assignment = /^(\s*([^\s=]+)[ \t]*=[ \t]*)(.*?)([ \t]*)$/.exec(content);
  return { section, comment, assignment };
}

export function readIni(ini: string) {
  const sections = new Map<string, Map<string, string[]>>();
  const duplicates = new Set<string>();
  let section: Map<string, string[]> | undefined;
  for (const line of ini.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)) {
    const { section: name, assignment } = iniLine(line);
    if (name) {
      if (sections.has(name)) duplicates.add(name);
      section = sections.get(name) ?? new Map();
      sections.set(name, section);
    } else if (section && assignment) {
      const key = assignment[2]!.toLowerCase();
      const values = section.get(key) ?? [];
      values.push(assignment[3]!.trim());
      section.set(key, values);
    }
  }
  return (sectionName: string, key: string): string | undefined => {
    const name = sectionName.toLowerCase();
    if (duplicates.has(name)) return;
    const values = sections.get(name)?.get(key.toLowerCase());
    // Ambiguous settings must never qualify as a safe listener configuration.
    return values?.length === 1 ? values[0] : undefined;
  };
}

export function patchIni(ini: string, settings: Record<string, Record<string, string>>): string {
  const newline = /\r\n|\n|\r/.exec(ini)?.[0] ?? "\n";
  const bom = ini.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = ini.slice(bom.length).split(/\r\n|\n|\r/);
  const ended = lines.at(-1) === "";
  if (ended) lines.pop();
  const sections = new Map(Object.entries(settings).map(([name, fields]) => [name.toLowerCase(), {
    name, fields: new Map(Object.entries(fields).map(([key, value]) => [key.toLowerCase(), { key, value }])),
    found: false, seen: new Set<string>(),
  }]));
  const result: string[] = [];
  let active: ReturnType<typeof sections.get>;

  function addMissingFields() {
    if (!active) return;
    for (const [key, field] of active.fields) {
      if (!active.seen.has(key)) {
        result.push(field.key + "=" + field.value);
        active.seen.add(key);
      }
    }
  }

  for (const line of lines) {
    const { section, assignment, comment } = iniLine(line);
    if (section) {
      addMissingFields();
      active = sections.get(section);
      if (active?.found) {
        // xrdp looks up the first matching section. Merging an administrator's
        // duplicate sections could unintentionally activate other settings.
        throw new GatewayError(400, "DESKTOP_INI_DUPLICATE_SECTION", "Resolve duplicate xrdp configuration sections before running setup.");
      }
      if (active) active.found = true;
    }
    const key = assignment?.[2]?.toLowerCase();
    const field = key && active?.fields.get(key);
    if (!assignment || !field || !active || !key) result.push(line);
    else if (!active.seen.has(key)) {
      result.push(assignment[1] + field.value + assignment[4] + comment);
      active.seen.add(key);
    } else if (comment) {
      result.push(/^\s*/.exec(line)![0] + comment);
    }
  }
  addMissingFields();
  for (const section of sections.values()) {
    if (section.found) continue;
    if (result.length && result.at(-1) !== "") result.push("");
    result.push("[" + section.name + "]");
    active = section;
    addMissingFields();
  }
  return bom + result.join(newline) + (ended ? newline : "");
}
