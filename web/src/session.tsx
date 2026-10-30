import {useEffect, useState} from "react";
import {Activity, Eye, EyeOff, Loader2} from "lucide-react";
import {App} from "./app";
import {resetCurveWorker} from "./curve-data";
import {ThemeToggle} from "./theme";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Card, CardContent, CardHeader, CardTitle} from "@/components/ui/card";

export function Session() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/session", {signal: controller.signal, cache: "no-store"}).then(response => {
      if (!response.ok && response.status !== 401) throw new Error("Unable to check your session");
      if (!controller.signal.aborted) setAuthenticated(response.ok);
    }).catch(error => {if (!controller.signal.aborted) {setError(String(error)); setAuthenticated(false);}});
    const expired = () => {resetCurveWorker(); setAuthenticated(false); setKey("");};
    window.addEventListener("et-auth-expired", expired);
    return () => {controller.abort(); window.removeEventListener("et-auth-expired", expired);};
  }, []);

  async function login() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/login", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({key: key.trim()})});
      if (!response.ok) throw new Error((await response.json()).error || "Sign in failed");
      setKey("");
      setAuthenticated(true);
    } catch (error) {setError(error instanceof Error ? error.message : String(error));}
    finally {setBusy(false);}
  }

  async function logout() {
    try {
      const response = await fetch("/api/logout", {method: "POST"});
      if (!response.ok && response.status !== 401) throw new Error("Sign out failed");
      resetCurveWorker();
      setError("");
      setAuthenticated(false);
    } catch (error) {setError(String(error));}
  }

  if (authenticated) return <>
    <App onLogout={() => void logout()} />
    {error && <p role="alert" className="fixed right-4 bottom-4 rounded-lg border bg-background p-3 text-sm text-destructive">{error}</p>}
  </>;
  return <div className="grid min-h-svh place-items-center bg-gradient-to-br from-primary/5 via-background to-background px-4">
    <div className="absolute top-4 right-4"><ThemeToggle /></div>
    {authenticated === null ? <Loader2 aria-label="Checking session" className="size-6 animate-spin text-muted-foreground" /> :
      <Card className="w-full max-w-sm py-6">
        <CardHeader className="flex flex-col items-center gap-3 text-center">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary"><Activity /></span>
          <CardTitle className="text-xl">Experiment tracker</CardTitle>
        </CardHeader>
        <CardContent>
          <form className="space-y-5" onSubmit={event => {event.preventDefault(); void login();}}>
            <div className="space-y-2">
              <label htmlFor="access-key" className="text-sm font-medium">Access key</label>
              <div className="relative">
                <Input id="access-key" name="access-key" type={showKey ? "text" : "password"} autoComplete="current-password" maxLength={256}
                  placeholder="Key printed by the server" value={key} onChange={event => setKey(event.target.value)} className="pr-10 font-mono" autoFocus />
                <Button type="button" size="icon-sm" variant="ghost" className="absolute top-0.5 right-1" aria-label={showKey ? "Hide key" : "Show key"}
                  onClick={() => setShowKey(value => !value)}>{showKey ? <EyeOff /> : <Eye />}</Button>
              </div>
            </div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <Button type="submit" className="w-full" disabled={busy || !key.trim()}>{busy && <Loader2 className="animate-spin" />}Sign in</Button>
          </form>
        </CardContent>
      </Card>}
  </div>;
}
