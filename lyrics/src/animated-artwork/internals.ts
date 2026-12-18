export function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function catalogId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const id = value.trim();
	return /^[1-9]\d{0,29}$/.test(id) ? id : null;
}

export function storefrontId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const id = value.trim().toLowerCase();
	// Apple's catalog storefront path is a territory ID, not a locale like en-US.
	return /^[a-z]{2}$/.test(id) ? id : null;
}

export function metadata(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 512 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null;
	return value.normalize("NFKC").toLowerCase().replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s+/g, " ").trim() || null;
}

export function gtin(value: unknown): string | null {
	if (typeof value !== "string" || !/^(?:\d{8}|\d{12,14})$/.test(value) || /^0+$/.test(value)) return null;
	let sum = 0;
	for (let i = value.length - 1, weight = 1; i >= 0; i--, weight = 4 - weight) {
		sum += Number(value[i]) * weight;
	}
	return sum % 10 === 0 ? value.padStart(14, "0") : null;
}

export function releaseYear(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1877 && value <= 2100 ? value : null;
}

export function releaseDate(value: unknown): string | null {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || releaseYear(Number(value.slice(0, 4))) === null) return null;
	const time = new Date(value + "T00:00:00Z");
	return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === value ? value : null;
}

export function trackCount(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 5000 ? value : null;
}

export function awaitWhileCurrent<T>(signal: AbortSignal, operation: () => T | PromiseLike<T>): Promise<T | null> {
	if (signal.aborted) return Promise.resolve(null);
	return new Promise(resolve => {
		let done = false;
		const finish = (value: T | null) => {
			if (done) return;
			done = true;
			signal.removeEventListener("abort", onAbort);
			resolve(signal.aborted ? null : value);
		};
		const onAbort = () => finish(null);
		signal.addEventListener("abort", onAbort, { once: true });
		try { Promise.resolve(operation()).then(finish, () => finish(null)); }
		catch { finish(null); }
	});
}
