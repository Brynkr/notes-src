// What to tell the owner when git refuses: a plain explanation and how to fix
// it, from git's own error text. Notes never repairs the repository itself.

const PROBLEMS: [RegExp, (m: RegExpExecArray) => string][] = [
  [
    /Unable to create '([^']+\.lock)': File exists/i,
    (m) => `Git is locked by a leftover lock file, or another git program is working in the notes folder. Close other git tools; if none are running, delete ${m[1]}, then press Sync now.`,
  ],
  [/detected dubious ownership/i, () => "Git doesn't trust the notes folder because another user owns it. Run the safe.directory command git shows below, then press Sync now."],
  [/gpg failed to sign|failed to sign the data/i, () => "Git is set to sign commits and signing failed. Turn signing off for the notes folder (git config commit.gpgsign false), then press Sync now."],
  [/no space left on device|disk full/i, () => "The disk is full. Free some space, then press Sync now."],
  [/pre-receive hook declined|protected branch|\[remote rejected\]/i, () => "GitHub refused the push. Check the repository's branch protection and rules, then press Sync now."],
  [/^Authentication failed|permission denied \(publickey/i, () => "The remote didn't accept this computer's sign-in. Check its SSH key or sign in to GitHub again, then press Sync now."],
  [/object file .* is empty|bad object|index file corrupt|loose object .* is corrupt/i, () => "The git repository looks damaged. Your note files are still there: copy the notes folder somewhere safe before repairing it."],
  [/insufficient permission|permission denied|operation not permitted/i, () => "Git isn't allowed to write in the notes folder. Check the folder's permissions (and any antivirus lock), then press Sync now."],
  // Anything else that stopped the commit: usually a hook or a git setting.
  [/^git refused to commit/i, () => "A commit hook or git setting on this computer may be blocking it. Run git commit in the notes folder to see why, then press Sync now."],
];

/** Explanation and fix for a sync error message, or null when the message already says enough. */
export function explainGitProblem(message: string | null): string | null {
  if (!message) return null;
  for (const [pattern, text] of PROBLEMS) {
    const m = pattern.exec(message);
    if (m) return text(m);
  }
  return null;
}
