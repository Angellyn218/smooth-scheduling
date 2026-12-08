import { headers } from "next/headers";
import { Suspense } from "react";
import { SignInWithGoogle } from "@/components/auth/sign-in-button";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { auth } from "@/lib/auth";

export default function Home() {
  return (
    <div className="flex flex-1 items-center justify-center bg-zinc-50 font-sans dark:bg-black">
      <main className="flex w-full max-w-md flex-col items-center gap-6 rounded-lg bg-white p-10 text-center dark:bg-zinc-950">
        <h1 className="text-2xl font-semibold tracking-tight text-black dark:text-zinc-50">Auto Scheduler</h1>
        {/* The shell above is prerendered; the session check streams in per request. */}
        <Suspense fallback={<p className="text-zinc-400">Loading…</p>}>
          <AuthStatus />
        </Suspense>
      </main>
    </div>
  );
}

async function AuthStatus() {
  const session = await auth.api.getSession({ headers: await headers() });

  if (!session) {
    return (
      <>
        <p className="text-zinc-600 dark:text-zinc-400">Sign in with Google to connect your calendar.</p>
        <SignInWithGoogle />
      </>
    );
  }

  return (
    <>
      <p className="text-zinc-600 dark:text-zinc-400">
        Signed in as <span className="font-medium text-black dark:text-zinc-50">{session.user.email}</span>
      </p>
      <SignOutButton />
    </>
  );
}
