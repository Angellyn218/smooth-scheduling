"use client";

import { useRouter } from "next/navigation";
import { signOut } from "@/lib/auth-client";

export function SignOutButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={() => signOut({ fetchOptions: { onSuccess: () => router.refresh() } })}
      className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-gray-50 dark:hover:bg-zinc-900"
    >
      Sign out
    </button>
  );
}
