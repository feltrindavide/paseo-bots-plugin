import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("imports resources into one workspace and hides disabled skills from discovery", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-bot-skills-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source", "weekly");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "SKILL.md"), "---\nname: weekly\ndescription: Draft a report\n---\nGroup by project.\n");
  await writeFile(join(source, "template.md"), "# Report");
  await mkdir(join(source, ".git"));
  await writeFile(join(source, ".git", "config"), "Repository metadata");
  await mkdir(join(source, "nested", ".GIT"), { recursive: true });
  await writeFile(join(source, "nested", ".GIT", "config"), "Repository metadata");
  const { createSkills } = await import("../server/skills.ts");
  const first = createSkills(join(root, "first", "workspace"));
  const second = createSkills(join(root, "second", "workspace"));
  const importWeekly = () => first.commitManagement({ action: "import", source }, "user");
  await importWeekly();
  assert.equal((await first.list())[0].id, "weekly");
  assert.equal(await readFile(join(root, "first/workspace/.agents/skills/weekly/template.md"), "utf8"), "# Report");
  await assert.rejects(readFile(join(root, "first/workspace/.agents/skills/weekly/.git/config")), { code: "ENOENT" });
  await assert.rejects(readFile(join(root, "first/workspace/.agents/skills/weekly/nested/.GIT/config")), { code: "ENOENT" });
  await assert.rejects(importWeekly(), /SKILL_EXISTS/);
  await first.commitManagement({ action: "toggle", id: "weekly", enabled: false }, "user");
  assert.equal((await first.list())[0].enabled, false);
  await assert.rejects(readFile(join(root, "first/workspace/.agents/skills/weekly/SKILL.md")), /ENOENT/);
  assert.deepEqual(await second.list(), []);
  await first.commitManagement({ action: "toggle", id: "weekly", enabled: true }, "user");
  assert.equal((await first.list())[0].enabled, true);
});

test("Windows rejects reserved Skill directory names before writing", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-bot-skills-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  t.after(() => Object.defineProperty(process, "platform", platform));
  Object.defineProperty(process, "platform", { value: "win32" });
  const { createSkills } = await import("../server/skills.ts");
  const skills = createSkills(join(root, "workspace"));
  await assert.rejects(skills.previewWrite({ id: "con", description: "Contact", body: "Body" }, true),
    { message: "INVALID_SKILL_NAME" });
});

test("maps only supported public skill links to a GitHub repository", async () => {
  const { parseSkillLink } = await import("../server/skills.ts");
  assert.deepEqual(parseSkillLink("https://skills.sh/vercel-labs/skills/find-skills"), {
    repo: "https://github.com/vercel-labs/skills.git", name: "find-skills",
  });
  assert.deepEqual(parseSkillLink("https://www.skills.sh/theclaymethod/unslop/unslop"), {
    repo: "https://github.com/theclaymethod/unslop.git", name: "unslop",
  });
  assert.deepEqual(parseSkillLink("https://github.com/owner/repo/tree/main/skills/foo"), {
    repo: "https://github.com/owner/repo.git", ref: "main", path: "skills/foo",
  });
  assert.throws(() => parseSkillLink("https://github.com.evil.example/owner/repo"), /INVALID_SKILL_SOURCE/);
  assert.throws(() => parseSkillLink("https://www.skills.sh.evil.example/owner/repo/foo"), /INVALID_SKILL_SOURCE/);
});

test("public Skill imports launch Git with an empty global configuration", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-skill-git-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "git.cjs");
  await writeFile(script, `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    assert.equal(fs.statSync(process.env.GIT_CONFIG_GLOBAL).isFile(), true);
    assert.equal(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL, "utf8"), "");
    assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(process.env.GIT_TERMINAL_PROMPT, "0");
    const args = process.argv.slice(2);
    if (args.includes("init")) fs.mkdirSync(args.at(-1));
    if (args.includes("checkout")) fs.writeFileSync("SKILL.md", "---\\nname: weekly\\n---\\nWeekly report\\n");
    if (args.includes("rev-parse")) console.log("a".repeat(40));
  `);
  if (process.platform === "win32") {
    await writeFile(join(root, "git.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    await writeFile(join(root, "git"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });
  }
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  process.env.PATH = root;
  const { createSkills } = await import("../server/skills.ts");
  const skills = createSkills(join(root, "workspace"));
  const [skill] = await skills.previewImport("https://github.com/example/weekly");
  assert.equal(skill.id, "weekly");
  assert.equal(skill.revision, "a".repeat(40));
});

test("Bot edits can be restored and cannot overwrite a user-created Skill", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-bot-skills-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { createSkills } = await import("../server/skills.ts");
  const skills = createSkills(join(root, "workspace"));
  await skills.commitWrite({ id: "me", description: "User", body: "Original" }, "user", true);
  await assert.rejects(skills.commitWrite({ id: "me", description: "Changed", body: "Agent edit" }, "bot", false), /SKILL_USER_OWNED/);
  await skills.commitWrite({ id: "bot", description: "Bot", body: "First" }, "bot", true);
  await skills.commitWrite({ id: "bot", description: "Revision", body: "Second" }, "bot", false);
  assert.equal((await skills.list()).find((item) => item.id === "bot").canRestore, true);
  const { preview } = await skills.inspectSkillChange({ action: "restore", id: "bot" }, "Review Bot");
  assert.match(preview.currentContent, /^---\n[^]*description: Revision[^]*\n---\n\nSecond\n$/);
  assert.match(preview.restoredContent, /^---\n[^]*description: Bot[^]*\n---\n\nFirst\n$/);
  await skills.commitManagement({ action: "restore", id: "bot" }, "user");
  assert.equal((await skills.list()).find((item) => item.id === "bot").body, "First");
});

test("Bot cannot toggle or delete a user-created Skill", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-bot-skills-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { createSkills } = await import("../server/skills.ts");
  const skills = createSkills(join(root, "workspace"));
  await skills.commitWrite({ id: "me", description: "User", body: "Original" }, "user", true);
  await assert.rejects(skills.commitManagement({ action: "toggle", id: "me", enabled: false }, "bot"), /SKILL_USER_OWNED/);
  await assert.rejects(skills.commitManagement({ action: "delete", id: "me" }, "bot"), /SKILL_USER_OWNED/);
  await assert.rejects(skills.inspectSkillChange({ action: "toggle", id: "me", enabled: false }, "Review Bot"), /SKILL_USER_OWNED/);
  await assert.rejects(skills.inspectSkillChange({ action: "delete", id: "me" }, "Review Bot"), /SKILL_USER_OWNED/);
  const [still] = await skills.list();
  assert.equal(still.id, "me");
  assert.equal(still.enabled, true);
  assert.equal(still.source, "user");
  await skills.commitManagement({ action: "toggle", id: "me", enabled: false }, "user");
  assert.equal((await skills.list())[0].enabled, false);
  await skills.commitManagement({ action: "delete", id: "me" }, "user");
  assert.deepEqual(await skills.list(), []);
});

test("Bot can inspect, toggle, and delete its own Skill", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-bot-skills-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { createSkills } = await import("../server/skills.ts");
  const skills = createSkills(join(root, "workspace"));
  await skills.commitWrite({ id: "own", description: "Own", body: "Body" }, "bot", true);
  assert.equal((await skills.list()).find((item) => item.id === "own").source, "bot");

  const disable = await skills.inspectSkillChange({ action: "toggle", id: "own", enabled: false }, "Review Bot");
  assert.equal(disable.preview.kind, "skill.manage");
  assert.equal(disable.preview.action, "disable");
  assert.equal(disable.preview.skills[0].id, "own");
  await skills.commitManagement({ action: "toggle", id: "own", enabled: false }, "bot");
  const disabled = (await skills.list()).find((item) => item.id === "own");
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.source, "bot");

  const enable = await skills.inspectSkillChange({ action: "toggle", id: "own", enabled: true }, "Review Bot");
  assert.equal(enable.preview.action, "enable");
  await skills.commitManagement({ action: "toggle", id: "own", enabled: true }, "bot");
  assert.equal((await skills.list()).find((item) => item.id === "own").enabled, true);

  const removal = await skills.inspectSkillChange({ action: "delete", id: "own" }, "Review Bot");
  assert.equal(removal.preview.action, "delete");
  await skills.commitManagement({ action: "delete", id: "own" }, "bot");
  assert.deepEqual(await skills.list(), []);
});

test("one assistant cannot import a private Skill from another assistant's directory", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-bot-skills-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { createSkills } = await import("../server/skills.ts");
  const privateRoot = join(root, "bots");
  const other = join(privateRoot, "other", "workspace");
  await createSkills(other, privateRoot).commitWrite({ id: "other", description: "Private", body: "Private" }, "bot", true);
  const skills = createSkills(join(privateRoot, "mine", "workspace"), privateRoot);
  await assert.rejects(skills.preview(join(other, ".agents", "skills", "other")), /INVALID_SKILL_SOURCE/);
  assert.deepEqual(await skills.list(), []);
});
