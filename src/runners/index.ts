import { antigravityRunner } from "./antigravity.js";
import { claudeRunner } from "./claude-code.js";
import { codexRunner } from "./codex.js";
import type { CliId } from "../sdk/protocol.js";
import type { CliRunner, RunnerOptions } from "./common.js";

export type { CliRunner, LoginContext, RunContext } from "./common.js";
export type RunnerRegistry = Record<CliId, CliRunner>;

export function createRunners(options: RunnerOptions): RunnerRegistry {
  return {
    "claude-code": claudeRunner(options),
    codex: codexRunner(options),
    antigravity: antigravityRunner(options),
  };
}
