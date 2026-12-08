import { auth } from "@/lib/auth";
import { toNextJsHandler } from "better-auth/next-js";

// Handles /api/auth/* (sign-in redirect, Google callback, session, sign-out).
export const { GET, POST } = toNextJsHandler(auth);
