/* SPDX-License-Identifier: GPL-3.0-only */
import { mountPublicLyrics } from "./panel";
if (document.body) mountPublicLyrics();
else document.addEventListener("DOMContentLoaded", () => mountPublicLyrics(), { once: true });
