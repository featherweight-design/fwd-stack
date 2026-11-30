# @fwd-stack/copy-editor

Staging-only on-page copy editor. This release holds the core logic and an optional copy walker.
No UI and no server handlers yet.

Shipped as TypeScript source. Entries:

- `@fwd-stack/copy-editor/core`: types, submission parsing, validation rules, sheet and CSV helpers.
  Runtime-neutral; imports neither `node:fs` nor `typescript`.
- `@fwd-stack/copy-editor/walker`: Node-only adapter that reads copy files into rows. Needs the
  optional `typescript` peer. Imported from this entry only.

Walker v1 edits plain strings and literal `{name}` placeholder strings. Functions, template
literals with expressions, arrays of objects and concatenations are read-only rows with a reason.

## Walker limits

Copy must be `export const NAME = {...}` with `NAME` matching the host's include pattern.
`export default`, `export { x }` lists and non-const exports are not scanned in v1.

## Sheet

The CSV sheet is for the importer. Do not open an untrusted sheet in a spreadsheet and re-save it:
cells are written verbatim, with no formula guard.
