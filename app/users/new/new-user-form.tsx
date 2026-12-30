"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

export default function NewUserForm({ needsUsername }: { needsUsername: boolean }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [sendEmail, setSendEmail] = useState(false);
  const [createdId, setCreatedId] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, ...(needsUsername && { username }), email, password }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(data.error ?? "Failed to create user.");
      setSaving(false);
      return;
    }
    if (sendEmail) {
      const { user_id: id } = await res.json();
      const sent = await fetch(`/api/admin/users/${encodeURIComponent(id)}/send-password-reset`, { method: "POST" });
      if (!sent.ok) {
        const data = await sent.json().catch(() => ({}));
        setError(`The user was created, but the email was not sent: ${data.error ?? "try again later."}`);
        setCreatedId(id);
        setSaving(false);
        return;
      }
    }
    router.push("/users");
  }

  return (
    <div className="flex flex-col h-full">
      <header className="h-14 border-b border-border flex items-center px-4 md:px-8 shrink-0 bg-background/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="flex items-center gap-3">
          <Link href="/users" className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors">
            <ArrowLeft className="w-3 h-3" /> Users
          </Link>
          <span className="text-border select-none">/</span>
          <span className="text-[13px] font-semibold text-foreground">New User</span>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 md:p-8">
        <div className="max-w-md">
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="text-sm font-medium">Name</label>
              <Input
                className="mt-1.5"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            {needsUsername && (
              <div>
                <label className="text-sm font-medium">Username</label>
                <Input
                  className="mt-1.5"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                />
              </div>
            )}
            <div>
              <label className="text-sm font-medium">Email</label>
              <Input
                className="mt-1.5"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="text-sm font-medium">Password</label>
              <Input
                className="mt-1.5"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="text-sm font-medium">Confirm password</label>
              <Input
                className="mt-1.5"
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
              />
            </div>
            <label className="flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={sendEmail}
                onChange={(e) => setSendEmail(e.target.checked)}
                className="mt-0.5 rounded border-border"
              />
              <span className="text-sm text-muted-foreground">
                Email them a link to set their own password. Without this nobody is emailed.
              </span>
            </label>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <div className="flex gap-2 pt-2">
              {createdId ? (
                <Button type="button" onClick={() => router.push(`/users/${encodeURIComponent(createdId)}`)}>
                  Open the user
                </Button>
              ) : (
                <Button type="submit" disabled={saving} className="gap-1.5">
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {saving ? "Creating…" : "Create user"}
                </Button>
              )}
              <Button type="button" variant="outline" onClick={() => router.push("/users")}>
                Cancel
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
