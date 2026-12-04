import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { execFile, spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

const SHELL_TOOLS = new Set(["bash", "shell"])
const PATCH_TOOLS = new Set(["apply_patch", "patch"])

const BOUNDARY = new Set(["\n", ";", "|", "&", "(", "`"])
const SEGMENT_END = new Set(["\n", ";", "|", "&", ")", "`"])
BOUNDARY.add(")")
BOUNDARY.add("{")
BOUNDARY.add("}")
BOUNDARY.add("!")
const PREFIX_WORDS = new Set([
  "xargs",
  "command",
  "exec",
  "time",
  "nohup",
  "nice",
  "env",
  "do",
  "then",
  "else",
  "elif",
])

/**
 * Commands that would permanently destroy data and cannot be safely rewritten
 * to a reversible move. They are rejected so an agent cannot route around the
 * Trash guarantee through an alternate binary, an empty-Trash call, or a
 * nested interpreter.
 *
 * Detection is command-position aware: it walks unquoted shell segments, so
 * the words "empty trash" inside a quoted argument or a commit message are
 * not treated as commands.
 */
function splitSegments(command: string): string[] {
  const segments: string[] = []
  let current = ""
  let single = false
  let double = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (single) {
      current += ch
      if (ch === "'") single = false
      continue
    }
    if (double) {
      if (ch === "\\") {
        current += ch + (command[i + 1] ?? "")
        i++
        continue
      }
      current += ch
      if (ch === '"') double = false
      continue
    }
    if (ch === "\\") {
      current += ch + (command[i + 1] ?? "")
      i++
      continue
    }
    if (ch === "'") {
      single = true
      current += ch
      continue
    }
    if (ch === '"') {
      double = true
      current += ch
      continue
    }
    if (SEGMENT_END.has(ch) || ch === "(") {
      segments.push(current)
      current = ""
      continue
    }
    current += ch
  }
  segments.push(current)
  return segments
}

type ShellWord = { raw: string; value: string }

function parseShellWords(segment: string): ShellWord[] {
  const words: ShellWord[] = []
  let raw = ""
  let value = ""
  let single = false
  let double = false
  const flush = () => {
    if (raw) words.push({ raw, value })
    raw = ""
    value = ""
  }

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
    if (single) {
      raw += ch
      if (ch === "'") single = false
      else value += ch
      continue
    }
    if (double) {
      raw += ch
      if (ch === "\\") {
        const next = segment[i + 1] ?? ""
        raw += next
        value += next
        i++
      } else if (ch === '"') {
        double = false
      } else {
        value += ch
      }
      continue
    }
    if (ch === "\\") {
      raw += ch
      const next = segment[i + 1] ?? ""
      raw += next
      value += next
      i++
      continue
    }
    if (ch === "'") {
      raw += ch
      single = true
      continue
    }
    if (ch === '"') {
      raw += ch
      double = true
      continue
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flush()
      continue
    }
    raw += ch
    value += ch
  }
  flush()
  return words
}

function baseName(token: string): string {
  const slash = token.lastIndexOf("/")
  return slash >= 0 ? token.slice(slash + 1) : token
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"])

function containsRmCommand(command: string, depth: number): boolean {
  if (depth > 8) return true
  if (findBlockedCommandInner(command, depth) !== undefined) return true
  return rewriteRmCommand(command) !== command
}

function findBlockedCommandInner(command: string, depth: number): string | undefined {
  if (depth > 8) return "nested command depth limit"

  const tick = String.fromCharCode(96)
  const nestedPatterns = [/\$\(([^()]*)\)/g, new RegExp(tick + "([^" + tick + "]*)" + tick, "g")]
  for (const pattern of nestedPatterns) {
    for (const match of command.matchAll(pattern)) {
      if (match[1] && containsRmCommand(match[1], depth + 1)) {
        return "nested command substitution containing a deletion command"
      }
    }
  }

  for (const segment of splitSegments(command)) {
    const words = parseShellWords(segment.trim())
    if (words.length === 0) continue

    for (let j = 0; j < words.length; j++) {
      const name = baseName(words[j]!.value)
      if (name === "eval") {
        const nested = words.slice(j + 1).map((word) => word.value).join(" ")
        if (containsRmCommand(nested, depth + 1)) return "eval containing a deletion command"
      }
      if (name === "env") {
        const sIndex = words.findIndex((word, index) => index > j && word.value === "-S")
        if (sIndex >= 0 && words[sIndex + 1] &&
            containsRmCommand(words[sIndex + 1]!.value, depth + 1)) {
          return "env -S containing a deletion command"
        }
      }
      if (SHELL_NAMES.has(name)) {
        for (let k = j + 1; k < words.length - 1; k++) {
          const option = words[k]!.value
          if (option.startsWith("-") && /c/.test(option.replace(/^-+/, "")) &&
              containsRmCommand(words[k + 1]!.value, depth + 1)) {
            return "nested shell containing a deletion command"
          }
        }
      }
    }

    let i = 0
    while (i < words.length) {
      const value = words[i]!.value
      if (PREFIX_WORDS.has(baseName(value)) || ASSIGNMENT.test(value) || value === "{" || value === "!") {
        i++
        continue
      }
      break
    }
    if (i >= words.length) continue

    const rawName = words[i]!.raw
    const name = baseName(words[i]!.value)
    const restWords = words.slice(i + 1)
    const rest = restWords.map((word) => word.value).join(" ")

    if (name === "sudo" || name === "doas") {
      if (restWords.some((word) => baseName(word.value) === "rm")) return name + " rm"
      continue
    }
    if (name === "rm") {
      if (rawName !== "rm" || rawName.includes("/")) return "obfuscated or absolute-path rm"
      if (/(?:\.Trash\b|\.local\/share\/Trash\b)/i.test(rest)) {
        return "deleting the Trash directory"
      }
      continue
    }
    if (name === "osascript") {
      if (/\b(?:empty|delete)\b[\s\S]*\btrash\b/i.test(rest)) {
        return "emptying or deleting the Trash via osascript"
      }
      continue
    }
    if (name === "trash-empty") return "trash-empty"
    if (name === "gio") {
      if (/^trash\b/.test(rest) && /(?:^|\s)(?:--empty|-e)(?:\s|$)/.test(rest)) {
        return "gio trash --empty"
      }
      continue
    }
    if (name === "busybox" || name === "toybox") {
      if (restWords.some((word) => baseName(word.value) === "rm")) return name + " rm"
      continue
    }
    if (["unlink", "shred", "srm", "wipe"].includes(name)) return "permanent-delete command"
    if (name === "find") {
      if (/(?:^|\s)-delete(?:\s|$)/.test(rest)) return "find -delete"
      const execMatch = rest.match(/(?:^|\s)-(?:exec|execdir)\s+([\s\S]*?)(?:\s+\\?;|\s+\+|$)/)
      if (execMatch) {
        const blocked = findBlockedCommandInner(execMatch[1]!, depth + 1)
        if (blocked) return blocked
      }
      continue
    }
    if (name === "git") {
      if (/\bclean\b/.test(rest) || /\breset\b[\s\S]*--hard\b/.test(rest)) {
        return "git command that permanently removes working-tree data"
      }
      continue
    }
    if (name === "rsync" && /(?:^|\s)--delete(?:-[a-z]+)?(?:\s|$)/i.test(rest)) {
      return "rsync --delete"
    }
    if (name === "truncate" && /(?:^|\s)-s(?:ize)?(?:=|\s+)0(?:\s|$)/.test(rest)) {
      return "truncate to zero"
    }
    if (name === "dd" && /(?:^|\s)of=/.test(rest)) return "dd output overwrite"
    if (/^python[0-9.]*$/.test(name) &&
        /\b(?:os\.(?:remove|unlink|rmdir)|shutil\.rmtree|Path\([^)]*\)\.(?:unlink|rmdir)|\.unlink\(|\.rmdir\()\b/.test(rest)) {
      return "Python deletion API"
    }
    if (["node", "bun", "deno"].includes(name) &&
        /\b(?:fs\.)?(?:promises\.)?(?:rm|unlink|rmdir)(?:Sync)?\s*\(|\b(?:rmSync|unlinkSync|rmdirSync)\s*\(/.test(rest)) {
      return "JavaScript filesystem deletion API"
    }
    if (name === "ruby" &&
        /\b(?:FileUtils\.(?:rm|rm_r|rm_rf)|File\.(?:delete|unlink)|Dir\.(?:rmdir|delete))\b/.test(rest)) {
      return "Ruby deletion API"
    }
    if (name === "perl" && /\bunlink\s*(?:\(|\$|["'])/.test(rest)) return "Perl unlink"
    if (name === "php" && /\b(?:unlink|rmdir)\s*\(/.test(rest)) return "PHP deletion API"
    if ((name === "powershell" || name === "pwsh") && /\bRemove-Item\b/i.test(rest)) {
      return "PowerShell Remove-Item"
    }
  }

  return undefined
}

export function findBlockedCommand(command: string): string | undefined {
  return findBlockedCommandInner(command, 0)
}

interface Backend {
  argv: string[]
  builtin: boolean
}

export const FALLBACK_TRASH = "#!/bin/sh\nset -eu\n\nmove_one() {\n  src=$1\n  dir=$2\n  base=$(basename -- \"$src\")\n  dest=\"$dir/$base\"\n  i=1\n  while :; do\n    if mv -n -- \"$src\" \"$dest\"; then\n      if [ ! -e \"$src\" ] && [ ! -L \"$src\" ]; then\n        printf '%s\\n' \"$dest\"\n        return 0\n      fi\n    fi\n    if [ ! -e \"$dest\" ] && [ ! -L \"$dest\" ]; then return 1; fi\n    dest=\"$dir/$base $i\"\n    i=$((i + 1))\n  done\n}\n\nif [ \"$#\" -gt 0 ] && [ \"$1\" = \"--\" ]; then shift; fi\nos=$(uname -s)\nif [ \"$os\" = \"Darwin\" ]; then\n  root=\"$HOME/.Trash\"\n  mkdir -p \"$root\"\n  for p in \"$@\"; do\n    [ -e \"$p\" ] || [ -L \"$p\" ] || continue\n    move_one \"$p\" \"$root\" >/dev/null\n  done\n  exit 0\nfi\n\ndata=${XDG_DATA_HOME:-}\n[ -n \"$data\" ] || data=\"$HOME/.local/share\"\nroot=\"$data/Trash\"\nfiles=\"$root/files\"\ninfo=\"$root/info\"\nmkdir -p \"$files\" \"$info\"\nnow=$(date +%Y-%m-%dT%H:%M:%S)\nfor p in \"$@\"; do\n  [ -e \"$p\" ] || [ -L \"$p\" ] || continue\n  parent=$(dirname -- \"$p\")\n  abs=$(cd -- \"$parent\" && pwd -P)/$(basename -- \"$p\")\n  dest=$(move_one \"$p\" \"$files\")\n  name=$(basename -- \"$dest\")\n  enc=$(printf '%s' \"$abs\" | sed -e 's/%/%25/g' -e 's/ /%20/g' -e 's/#/%23/g')\n  printf '[Trash Info]\\n' > \"$info/$name.trashinfo\"\n  printf 'Path=%s\\n' \"$enc\" >> \"$info/$name.trashinfo\"\n  printf 'DeletionDate=%s\\n' \"$now\" >> \"$info/$name.trashinfo\"\ndone\n"

function fallbackTrashPath(): string {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache")
  const dir = join(cache, "opencode", "rm-to-trash")
  const file = join(dir, "trash")
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, FALLBACK_TRASH)
  chmodSync(file, 0o755)
  return file
}

function resolveTrash(): Backend | undefined {
  for (const bin of ["/usr/bin/trash", "/opt/homebrew/bin/trash", "/usr/local/bin/trash"]) {
    if (existsSync(bin)) return { argv: [bin], builtin: false }
  }
  if (!spawnSync("trash", ["--help"], { stdio: "ignore" }).error) {
    return { argv: ["trash"], builtin: false }
  }
  if (!spawnSync("trash-put", ["--version"], { stdio: "ignore" }).error) {
    return { argv: ["trash-put"], builtin: false }
  }
  if (!spawnSync("gio", ["help", "trash"], { stdio: "ignore" }).error) {
    return { argv: ["gio", "trash"], builtin: false }
  }
  try {
    return { argv: [fallbackTrashPath()], builtin: true }
  } catch {
    return undefined
  }
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function isCommandPosition(cmd: string, i: number): boolean {
  let k = i
  while (k > 0 && (cmd[k - 1] === " " || cmd[k - 1] === "\t")) k--
  if (k === 0) return true
  if (BOUNDARY.has(cmd[k - 1]!)) return true
  let b = k
  while (b > 0 && !BOUNDARY.has(cmd[b - 1]!)) b--
  const tokens = cmd.slice(b, k).split(/[ \t]+/).filter(Boolean)
  if (tokens.length === 0) return false
  if (PREFIX_WORDS.has(baseName(tokens[0]!)) || ASSIGNMENT.test(tokens[0]!)) return true
  const last = tokens[tokens.length - 1]!
  return last.endsWith("-exec") || last.endsWith("-execdir")
}

function findSegmentEnd(cmd: string, from: number): number {
  let single = false
  let double = false
  let i = from
  while (i < cmd.length) {
    const c = cmd[i]!
    if (single) {
      if (c === "'") single = false
      i++
      continue
    }
    if (double) {
      if (c === "\\") {
        i += 2
        continue
      }
      if (c === '"') double = false
      i++
      continue
    }
    if (c === "\\") {
      i += 2
      continue
    }
    if (c === "'") {
      single = true
      i++
      continue
    }
    if (c === '"') {
      double = true
      i++
      continue
    }
    if (SEGMENT_END.has(c)) return i
    i++
  }
  return i
}

function stripFlags(cmd: string, from: number, to: number): string | null {
  let cursor = from
  for (;;) {
    let start = cursor
    while (start < to && (cmd[start] === " " || cmd[start] === "\t")) start++
    if (start >= to) return null
    let end = start
    while (end < to && cmd[end] !== " " && cmd[end] !== "\t") end++
    const token = cmd.slice(start, end)
    if (token === "--") return cmd.slice(cursor, to)
    if (/^--?[A-Za-z0-9]/.test(token)) {
      cursor = end
      continue
    }
    return cmd.slice(cursor, to)
  }
}

export function rewriteRmCommand(command: string, trashCommand = "trash"): string {
  let out = ""
  let i = 0
  let single = false
  let double = false
  while (i < command.length) {
    const ch = command[i]!
    if (single) {
      out += ch
      if (ch === "'") single = false
      i++
      continue
    }
    if (double) {
      if (ch === "\\") {
        out += ch + (command[i + 1] ?? "")
        i += 2
        continue
      }
      out += ch
      if (ch === '"') double = false
      i++
      continue
    }
    if (ch === "'") {
      single = true
      out += ch
      i++
      continue
    }
    if (ch === '"') {
      double = true
      out += ch
      i++
      continue
    }
    if (
      ch === "r" &&
      command[i + 1] === "m" &&
      (command[i + 2] === " " || command[i + 2] === "\t") &&
      isCommandPosition(command, i)
    ) {
      const end = findSegmentEnd(command, i + 2)
      const rest = stripFlags(command, i + 2, end)
      if (rest !== null) {
        out += trashCommand + rest
        i = end
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

export function splitPatchDeletes(patchText: string): { text: string; paths: string[] } {
  const paths: string[] = []
  const lines = patchText.split("\n").filter((line) => {
    const m = /^\*\*\* Delete File:[ \t]*(.+?)[ \t]*\r?$/.exec(line)
    if (!m) return true
    paths.push(m[1]!)
    return false
  })
  return { text: lines.join("\n"), paths }
}

export function resolvePatchDeletePaths(paths: string[], directory: string): string[] {
  const root = realpathSync(directory)
  const safePaths: string[] = []

  for (const path of paths) {
    if (!path || path.includes("\0")) throw new Error("empty or invalid patch deletion path")
    if (isAbsolute(path)) throw new Error("absolute patch deletion paths are not allowed: " + path)
    const target = resolve(root, path)
    const rootRelative = relative(root, target)
    if (
      rootRelative === "" ||
      rootRelative === ".." ||
      rootRelative.startsWith(".." + sep) ||
      isAbsolute(rootRelative)
    ) {
      throw new Error("patch deletion path escapes the OpenCode workspace: " + path)
    }

    const realParent = realpathSync(dirname(target))
    const parentRelative = relative(root, realParent)
    if (
      parentRelative === ".." ||
      parentRelative.startsWith(".." + sep) ||
      isAbsolute(parentRelative)
    ) {
      throw new Error("patch deletion parent escapes the OpenCode workspace: " + path)
    }
    safePaths.push(join(realParent, basename(target)))
  }

  return [...new Set(safePaths)]
}

function hasRemainingOps(patchText: string): boolean {
  return /^\*\*\* (Add File|Update File|Delete File):/m.test(patchText)
}

/* ------------------------------------------------------------------ *
 * OpenCode 2.x (V2) plugin API. Structural types on purpose: the host
 * passes its own context object and we avoid a hard runtime dependency
 * on @opencode/plugin. Mirrors `Plugin.Context` / `Plugin.define`.
 * ------------------------------------------------------------------ */
type ToolExecuteBeforeEvent = {
  readonly tool: string
  readonly sessionID: string
  readonly messageID: string
  readonly id: string
  input: unknown
}

type Registration = { dispose: () => Promise<void> | void }

type V2Context = {
  readonly location?: { readonly directory?: string }
  readonly tool: {
    hook: (
      name: "execute.before",
      callback: (event: ToolExecuteBeforeEvent) => void | Promise<void>,
    ) => Promise<Registration>
  }
}

const RmToTrash = {
  id: "rm-to-trash",
  async setup(ctx: V2Context) {
    const backend = resolveTrash()
    const trashCommand = backend ? backend.argv.map(shellQuote).join(" ") : "trash"
    const directory = ctx.location?.directory ?? process.cwd()

    const registration = await ctx.tool.hook("execute.before", async (event) => {
      const raw = event.input
      if (!raw || typeof raw !== "object") return
      const args = { ...(raw as Record<string, unknown>) }
      const tool = event.tool.toLowerCase()

      if (SHELL_TOOLS.has(tool)) {
        const command = args.command
        if (typeof command === "string") {
          const blocked = findBlockedCommand(command)
          if (blocked) {
            throw new Error(
              `rm-to-trash: blocked a command that would permanently delete data (${blocked}). ` +
                `Nothing was executed. Use a reversible delete (move to Trash) or ask the user how to proceed.`,
            )
          }
          if (command.includes("rm")) {
            const rewritten = rewriteRmCommand(command, trashCommand)
            if (rewritten !== command) {
              args.command = rewritten
              event.input = args
            }
          }
        }
        return
      }

      if (PATCH_TOOLS.has(tool)) {
        const patchText = args.patchText
        if (typeof patchText !== "string" || !patchText.includes("Delete File")) return
        const { text, paths } = splitPatchDeletes(patchText)
        if (paths.length === 0) return
        if (!backend) {
          throw new Error("rm-to-trash: no Trash backend is available; patch deletions were blocked to preserve data.")
        }

        let safePaths: string[]
        try {
          safePaths = resolvePatchDeletePaths(paths, directory)
        } catch (error) {
          throw new Error(
            "rm-to-trash: rejected patch deletion path: " +
              (error instanceof Error ? error.message : String(error)),
          )
        }

        try {
          await execFileAsync(
            backend.argv[0]!,
            [...backend.argv.slice(1), "--", ...safePaths],
            { cwd: directory },
          )
        } catch (err) {
          throw new Error(
            "rm-to-trash: failed to move to Trash: " +
              paths.join(", ") +
              " (" +
              (err instanceof Error ? err.message : String(err)) +
              ")",
          )
        }

        if (!hasRemainingOps(text)) {
          throw new Error(
            `rm-to-trash: file(s) moved to Trash: ${paths.join(", ")}. The patch was deletion-only, nothing left to apply.`,
          )
        }
        args.patchText = text
        event.input = args
      }
    })

    return () => registration.dispose()
  },
}

export default RmToTrash
