import { handleSpeak } from "@/lib/speak";

export const runtime = "nodejs";
export const maxDuration = 30;

export const POST = (req: Request) => handleSpeak(req);
