import { test } from "node:test";
import { exitReview } from "./exit.ts";

test("opencode: closing a session gets it reviewed, and you can accept or reject what it suggests", (t) => exitReview(t, "opencode"));
