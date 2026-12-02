import { expect, test } from "bun:test";

test("pre-push builds and tests before deploying through make", async () => {
  const hook = await Bun.file(
    new URL("../../.githooks/pre-push", import.meta.url),
  ).text();
  const buildAndTest = hook.search(/^[ \t]*make build && make test[ \t]*$/m);
  const deploy = hook.search(/^[ \t]*make deploy-local[ \t]*$/m);

  expect(buildAndTest).toBeGreaterThanOrEqual(0);
  expect(deploy).toBeGreaterThan(buildAndTest);
  expect(hook).not.toContain("scripts/deploy-local.sh");
});

test("deploy-local builds the plugin before deploying it", () => {
  const result = Bun.spawnSync(["make", "-n", "deploy-local"], {
    cwd: new URL("../..", import.meta.url).pathname,
  });
  expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
  const output = new TextDecoder().decode(result.stdout);
  const install = output.indexOf("bash scripts/install-plugin-deps.sh plugin");
  const build = output.indexOf("bun run typecheck && bun run build");
  const deploy = output.indexOf("./scripts/deploy-local.sh --fix");

  expect(install).toBeGreaterThanOrEqual(0);
  expect(build).toBeGreaterThan(install);
  expect(deploy).toBeGreaterThan(build);
});
