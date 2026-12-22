import { logFetch } from "./fetch_logging.ts";
import { httpError, networkError, UserFacingError } from "./user_error.ts";

// Historical factors are for the amount that could actually have been invested
// on a funding date. Current reporting factors must not replace these.
export async function fetchHistoricalUsdConversionRates(
	currencies: string[],
	start: string,
	end: string,
	request: typeof fetch = fetch,
): Promise<Map<string, { date: string; factor: number }[]>> {
	const codes = [...new Set(currencies.map(code => code.trim().toUpperCase()))]
		.filter(code => code !== "USD");
	if (!codes.length) return new Map();
	const quotes = [...new Set(codes.map(code => code === "GBX" ? "GBP" : code))];
	const from = new Date(Date.parse(start) - 7 * 86_400_000).toISOString().slice(0, 10);
	const url = new URL("https://api.frankfurter.dev/v2/rates");
	url.search = new URLSearchParams({ base: "usd", quotes: quotes.join(",").toLowerCase(), from, to: end }).toString();
	return await logFetch(`Historical USD exchange rates (${quotes.join(", ")})`, async () => {
		let response: Response;
		try { response = await request(url, { signal: AbortSignal.timeout(10_000) }); }
		catch (cause) { throw networkError("FX history service", cause); }
		if (!response.ok) {
			await response.body?.cancel();
			throw new UserFacingError(httpError("FX history service", response.status, "Retry shortly.").userMessage,
				{ detail: `Historical exchange rates unavailable: HTTP ${response.status}` });
		}
		let data: unknown;
		try { data = await response.json(); }
		catch (cause) { throw new UserFacingError("FX history reply is not JSON. Retry.", { detail: "Invalid historical exchange rates", cause }); }
		if (!Array.isArray(data)) throw new UserFacingError("FX history reply has no rate list. Retry.", { detail: "Invalid historical exchange rates" });
		const result = new Map(codes.map(code => [code, [] as { date: string; factor: number }[]]));
		for (const row of data) {
			if (row?.base !== "USD" || !quotes.includes(row?.quote) ||
				!/^\d{4}-\d{2}-\d{2}$/.test(row?.date) ||
				!Number.isFinite(Date.parse(row.date)) || row.date < from || row.date > end ||
				typeof row.rate !== "number" || !Number.isFinite(row.rate) || row.rate <= 0 || !Number.isFinite(1 / row.rate)) {
				const problem = row?.base !== "USD" || !quotes.includes(row?.quote) ? "wrong currency pair"
					: typeof row.rate !== "number" ? "nonnumeric rate"
					: !Number.isFinite(row.rate) || row.rate <= 0 || !Number.isFinite(1 / row.rate) ? "nonpositive/infinite rate"
					: "date outside the requested range";
				throw new UserFacingError(`FX history service sent a ${problem}. Retry.`, { detail: "Invalid historical exchange rates" });
			}
			for (const code of codes) {
				if ((code === "GBX" ? "GBP" : code) === row.quote) {
					result.get(code)!.push({ date: row.date, factor: 1 / row.rate / (code === "GBX" ? 100 : 1) });
				}
			}
		}
		for (const [code, rows] of result) {
			rows.sort((a, b) => a.date.localeCompare(b.date));
			if (!rows.length || rows.some((row, index) => index > 0 && row.date === rows[index - 1].date)) {
				throw new UserFacingError(`${code}: FX history ${!rows.length ? "is empty" : "repeats a date"}. Retry; if unchanged, ask admin.`,
					{ detail: `Historical exchange rates unavailable for ${code}` });
			}
		}
		return result;
	});
}

export function findLastRowOnOrBefore<T extends { date: string }>(
	rows: readonly T[],
	date: string,
): T | undefined {
	let lo = 0;
	let hi = rows.length - 1;
	let best = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		if (rows[mid].date <= date) {
			best = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best >= 0 ? rows[best] : undefined;
}

export function historicalUsdFactor(
	rates: ReadonlyMap<string, { date: string; factor: number }[]>,
	currency: string,
	date: string,
): number {
	if (currency === "USD") return 1;
	const rows = rates.get(currency) ?? [];
	const row = findLastRowOnOrBefore(rows, date);
	if (!row || (row.date !== date && Date.parse(date) - Date.parse(row.date) > 7 * 86_400_000)) {
		throw new UserFacingError(`${currency}: ${row ? `last rate is ${row.date}` : "no earlier rate"} for ${date}. Retry; if unchanged, ask admin.`,
			{ detail: `Historical USD exchange rate unavailable for ${currency} on ${date}` });
	}
	return row.factor;
}

// Returned factors convert native amounts to the requested reporting currency.
export async function fetchConversionRates(
	currencies: string[],
	currency = "USD",
	request: typeof fetch = fetch,
): Promise<Map<string, number>> {
	if (!currencies.length) return new Map();
	const target = currency.trim().toUpperCase();
	const rates = await fetchUsdConversionRates([...currencies, target], request);
	const targetRate = rates.get(target)!;
	return new Map(currencies.map((source) => {
		const code = source.trim().toUpperCase();
		const factor = rates.get(code)! / targetRate;
		if (!Number.isFinite(factor) || factor <= 0) {
			throw new Error(`Conversion unavailable for ${code} to ${target}.`);
		}
		return [code, factor];
	}));
}

// Returned factors convert one unit of each requested currency into USD.
export async function fetchUsdConversionRates(
	currencies: string[],
	request: typeof fetch = fetch,
): Promise<Map<string, number>> {
	const normalized = [
		...new Set(currencies.map((currency) => currency.trim().toUpperCase())),
	];
	const quotes = [
		...new Set(
			normalized.map((currency) => currency === "GBX" ? "GBP" : currency),
		),
	].filter((currency) => currency !== "USD");
	const rates = new Map<string, number>([["USD", 1]]);
	await Promise.all(quotes.map((currency) =>
		logFetch(`Frankfurter USD/${currency} exchange rate`, async () => {
			try {
				let response: Response;
				try { response = await request(
					`https://api.frankfurter.dev/v2/rate/usd/${
						encodeURIComponent(currency.toLowerCase())
					}`,
					{ signal: AbortSignal.timeout(10_000) },
				); } catch (cause) { throw networkError(`${currency} rate service`, cause); }
				if (!response.ok) {
					await response.body?.cancel();
					throw response.status === 404
						? new UserFacingError(`FX service has no ${currency} rate. Ask admin to check currency support.`)
						: httpError(`${currency} rate service`, response.status, "Retry shortly.");
				}
				let data;
				try { data = await response.json(); }
				catch (cause) { throw new UserFacingError(`${currency} rate reply is not JSON. Retry.`, { cause }); }
				if (
					data?.base !== "USD" || data?.quote !== currency ||
					typeof data.rate !== "number" || !Number.isFinite(data.rate) ||
					data.rate <= 0 || !Number.isFinite(1 / data.rate)
				) {
					const problem = data?.base !== "USD" || data?.quote !== currency ? "wrong currency pair"
						: typeof data.rate !== "number" ? "nonnumeric rate" : "nonpositive/infinite rate";
					throw new UserFacingError(`${currency} rate service sent a ${problem}. Retry.`, { detail: "Invalid exchange rate" });
				}
				// The endpoint reports quote units per USD, so invert it.
				rates.set(currency, 1 / data.rate);
			} catch (error) {
				throw new UserFacingError(error instanceof UserFacingError ? error.userMessage : `${currency} rate request failed. Retry.`,
					{ detail: `Could not load USD exchange rate for ${currency}.`, cause: error });
			}
		})
	));
	return new Map(normalized.map((currency) => [
		currency,
		currency === "GBX" ? rates.get("GBP")! / 100 : rates.get(currency)!,
	]));
}
