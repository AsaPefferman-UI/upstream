import type { GitHubConfig } from "../github/types";

const CONFIG_STORAGE_KEY = "catch.github.config.v1";
const SPLIT_STORAGE_KEY = "catch.ui.splitPct.v1";

export const DEFAULT_CONFIG: GitHubConfig = {
  token: "",
  owner: "",
  repo: "",
  projectNumber: 0,
};

export function loadGitHubConfig(): GitHubConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<GitHubConfig>;
    return {
      token: typeof parsed.token === "string" ? parsed.token : "",
      owner: typeof parsed.owner === "string" && parsed.owner.trim() ? parsed.owner.trim() : DEFAULT_CONFIG.owner,
      repo: typeof parsed.repo === "string" && parsed.repo.trim() ? parsed.repo.trim() : DEFAULT_CONFIG.repo,
      projectNumber:
        typeof parsed.projectNumber === "number" && Number.isFinite(parsed.projectNumber) && parsed.projectNumber > 0
          ? parsed.projectNumber
          : DEFAULT_CONFIG.projectNumber,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveGitHubConfig(config: GitHubConfig): void {
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
}

export function clearGitHubToken(): GitHubConfig {
  const current = loadGitHubConfig();
  const next: GitHubConfig = { ...current, token: "" };
  saveGitHubConfig(next);
  return next;
}

export function isConfigReady(config: GitHubConfig): boolean {
  return Boolean(config.token.trim() && config.owner.trim() && config.repo.trim() && config.projectNumber > 0);
}

export function loadSplitPct(): number {
  try {
    const raw = localStorage.getItem(SPLIT_STORAGE_KEY);
    if (raw !== null && raw.trim() !== "") {
      const val = Number(raw);
      if (Number.isFinite(val) && val >= 0 && val <= 100) return val;
    }
  } catch {
    // Ignore storage read failure
  }
  return 56;
}

export function saveSplitPct(pct: number): void {
  try {
    localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(pct * 10) / 10));
  } catch {
    // Ignore storage write failure
  }
}
