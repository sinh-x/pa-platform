import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import * as core from "@pa-platform/pa-core/session-context";
export * from "@pa-platform/pa-core/session-context";

export const gitContextStatePath = (root: string) => core.gitContextStatePath(root, CONFIG_DIR_NAME);
export const loadGitContextReference = (root: string) => core.loadGitContextReference(root, CONFIG_DIR_NAME);
export const persistGitContextReference = (root: string, reference: string, branches: readonly core.GitBranch[], dependencies?: core.PersistGitReferenceDependencies) =>
  core.persistGitContextReference(root, reference, branches, CONFIG_DIR_NAME, dependencies);
export const collectGitContext: typeof core.collectGitContext = (previous, input, dependencies = {}) =>
  core.collectGitContext(previous, input, { ...dependencies, loadReference: dependencies.loadReference ?? loadGitContextReference });
