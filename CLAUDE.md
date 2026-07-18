Use Bun, not Node.

- `bun <file>` to run, `bun test` to test, `bun install` to add deps, `bun run <script>` for scripts.
- Prefer Bun's built-ins over npm equivalents: `Bun.serve()` (not express), `bun:sqlite`, `Bun.redis`, `Bun.sql`, built-in `WebSocket`, `Bun.file`, `Bun.$` for shell.
- Bun auto-loads `.env` — don't add `dotenv`.

Bun API docs live in `node_modules/bun-types/docs/**.mdx`.
