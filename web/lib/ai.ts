// The assistant's Claude settings, as the agent's /api/admin/ai API returns them.

export type AiSettings = {
  model: string;
  effort: string; // Anthropic's own name (low … max), shown as it is in every language
  // What the server's .env says, used until an administrator changes it here.
  default_model: string;
  default_effort: string;
  models: string[];
  efforts: string[];
  key_source: "saved" | "env" | "none";
  key_hint: string | null; // masked, e.g. sk-ant-••••••••wxyz
  key_unreadable: boolean; // saved here, but FNS_SECRET_KEY has changed since
  env_key: boolean;
  can_save_key: boolean; // FNS_SECRET_KEY is set
};

/** "claude-opus-5-6" → "Opus 5.6"; other IDs are shown as they are. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id;
}
