"use client";

import { signIn } from "@/lib/auth-client";

export function SignInWithGoogle() {
  return (
    <button
      type="button"
      onClick={() => signIn.social({ provider: "google", callbackURL: "/" })}
      className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-gray-50"
    >
      Continue with Google
    </button>
  );
}
