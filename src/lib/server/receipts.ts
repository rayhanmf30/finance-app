import { db } from './db';
import type { ReceiptExtraction } from '#lib/shared/models/domain';
import { GEMINI_API_KEY, GEMINI_MODEL, GROQ_API_KEY, GROQ_MODEL } from '$app/env/private';

/**
 * Ekstraksi struk via AI vision (pola KEUANGAN BOT v2.0) dengan rantai multi-penyedia:
 *
 * 1. **Gemini Flash** (utama) — endpoint OpenAI-compatible resmi
 *    `https://generativelanguage.googleapis.com/v1beta/openai/` — mendukung `image_url`
 *    base64 + `response_format: json_object`. Termurah untuk scan interaktif
 *    (free tier cukup untuk pemakaian personal).
 * 2. **Groq** (fallback) — `qwen/qwen3.8-27b`, satu-satunya model vision self-serve Groq.
 *
 * Lainnya:
 * - model via env `GEMINI_MODEL` / `GROQ_MODEL`, bila tidak diset memakai default masing-masing;
 * - penyedia tanpa API key dilewati; bila keduanya kosong → mock (dev/demo);
 * - model yang ditolak penyedia (decommissioned/model_not_found) → lanjut model berikutnya;
 * - error sementara (429/5xx/network) di-retry ber-backoff hingga MAX_RETRIES;
 * - parsing JSON toleran (buang ```json fence, ambil blok {...} pertama);
 * - validasi hasil sebelum dipakai.
 *
 * Catatan model:
 * - Gemini: model id dipin spesifik (bukan alias `-latest`) agar perubahan perilaku
 *   upstream tidak terjadi diam-diam;
 * - Groq: `qwen/qwen3.8-27b` adalah model reasoning hibrida — dikirim dengan
 *   `reasoning_effort: 'none'` agar token tidak habis untuk reasoning;
 *   `meta-llama/llama-4-scout` dan `llama-4-maverick` SUDAH DIHENTIKAN / dipindah
 *   ke tier enterprise Groq — jangan dipakai lagi.
 * https://console.groq.com/docs/vision | https://ai.google.dev/gemini-api/docs/openai
 */
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_DEFAULT_MODEL = 'qwen/qwen3.8-27b';
const MAX_RETRIES = 2;

const SYSTEM_PROMPT =
	'You are a precise Indonesian retail receipt extractor. ' +
	'You read receipt photos and output ONLY a single valid JSON object, no markdown, no explanation.';

const PROMPT = `Ekstrak SEMUA data pada foto struk belanja ini dan balas HANYA satu objek JSON valid:

{
  "merchantName": "Nama merchant/toko beserta cabang jika ada",
  "transactionDate": "tanggal struk format ISO 8601 (YYYY-MM-DDTHH:mm:ssZ), gunakan jam 12:00 jika jam tidak tercantum",
  "items": [
    { "name": "nama lengkap barang pada struk", "quantity": 1, "unitPrice": 10000, "discount": 0, "subtotal": 10000 }
  ],
  "tax": 0,
  "discount": 0,
  "total": 0
}

Aturan:
- cat = hanya di dalam JSON di atas; JANGAN menambah teks lain.
- Angka tanpa pemisah ribuan, titik desimal (mis. 43400.00).
- "discount" per item = potongan khusus baris itu (diskon produk/member), 0 jika tidak ada.
- "tax" = pajak/biaya layanan; "discount" (level transaksi) = potongan akhir/global; 0 jika tidak ada.
- "total" = nilai akhir dibayar. Jika total !== subtotal + tax - discount(level transaksi), koreksi item agar konsisten.
- Data yang tidak ada diisi 0 atau string kosong sesuai tipe.
- Fokus akurasi harga, kuantitas, diskon, dan total.`;

interface AiVisionResponse {
	choices?: { message?: { content?: string | null; reasoning?: string | null }; finish_reason?: string }[];
}

interface Provider {
	/** Nama penyedia — dipakai di pesan error dan log. */
	name: string;
	url: string;
	apiKey: string;
	/** Rantai model (urut prioritas) — model yang ditolak dilewati. */
	models: string[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parsing balasan AI yang toleran (pola `extractJson_` di KEUANGAN BOT):
 * - buang blok reasoning <think>...</think> dan pembungkus ```json ...```;
 * - bila masih gagal, ambil blok {...} pertama yang ditemukan.
 */
function parseAiJson(content: string): Record<string, unknown> {
	let text = (content ?? '').trim();
	text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
	text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		const match = text.match(/\{[\s\S]*\}/);
		if (!match) throw new Error('no JSON object');
		return JSON.parse(match[0]) as Record<string, unknown>;
	}
}

/** Fallback mock bila tidak ada API key penyedia mana pun (dev/demo). */
function mockExtraction(suggestedCategoryId: string | null): ReceiptExtraction {
	return {
		merchantName: 'Indomaret Kemang',
		transactionDate: new Date().toISOString(),
		items: [
			{ name: 'Indomie Goreng', quantity: 5, unitPrice: 3500, discount: 0, subtotal: 17500 },
			{ name: 'Teh Kotak 250ml', quantity: 2, unitPrice: 5000, discount: 0, subtotal: 10000 },
			{ name: 'Roti Tawar', quantity: 1, unitPrice: 18500, discount: 0, subtotal: 18500 }
		],
		tax: 1900,
		discount: 4500,
		total: 43400,
		suggestedCategoryId
	};
}

function providerErrorText(detail: string): string {
	try {
		const parsed = JSON.parse(detail) as { error?: { message?: string; code?: string } };
		if (parsed.error?.message) {
			return parsed.error.code ? `${parsed.error.code}: ${parsed.error.message}` : parsed.error.message;
		}
	} catch {
		/* bukan JSON — pakai potongan teks mentah */
	}
	return detail.slice(0, 300);
}

/**
 * Panggil endpoint OpenAI-compatible penyedia dengan retry ber-backoff.
 * - model yang ditolak penyedia (decommissioned/model_not_found) langsung lanjut model berikutnya;
 * - error sementara (429/5xx/network) diulang hingga MAX_RETRIES dengan jeda 500ms × percobaan.
 */
async function callProvider(provider: Provider, model: string, imageDataUrl: string): Promise<Response> {
	// qwen3.x adalah model reasoning hibrida — matikan mode berpikir agar token
	// tidak habis untuk reasoning dan keluar JSON langsung (`reasoning_effort: 'none'`).
	// Penyedia lain (mis. Gemini) tidak menerima field ini — jangan dikirim.
	const isQwen = model.toLowerCase().includes('qwen');

	const send = () =>
		fetch(provider.url, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${provider.apiKey}`,
				'content-type': 'application/json'
			},
			signal: AbortSignal.timeout(45_000),
			body: JSON.stringify({
				model,
				temperature: 0,
				max_completion_tokens: 2048,
				response_format: { type: 'json_object' },
				...(isQwen ? { reasoning_effort: 'none' } : {}),
				messages: [
					{ role: 'system', content: SYSTEM_PROMPT },
					{
						role: 'user',
						content: [
							{ type: 'text', text: PROMPT },
							{ type: 'image_url', image_url: { url: imageDataUrl } }
						]
					}
				]
			})
		});

	let lastDetail = '';
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		let res: Response;
		try {
			res = await send();
		} catch (err) {
			lastDetail = err instanceof Error ? err.message : String(err);
			if (attempt < MAX_RETRIES) {
				await sleep(500 * (attempt + 1));
				continue;
			}
			throw new Error(`Tidak dapat menghubungi ${provider.name} API: ${lastDetail}`);
		}

		if (res.ok) return res;

		const detail = await res.text().catch(() => '');
		const modelRelated = /decommissioned|model_not_found|does not exist|invalid model|not supported|unsupported/i.test(detail);
		if (res.status === 400 && modelRelated) {
			// Sinyal untuk pindah ke model berikutnya dalam rantai fallback.
			const err = new Error(`Model "${model}" ditolak ${provider.name}: ${providerErrorText(detail)}`);
			(err as { code?: string }).code = 'E_MODEL_REJECTED';
			throw err;
		}

		// 429 (rate limit) / 5xx (gangguan) / 401 sementara → coba ulang.
		const retryable = res.status === 429 || res.status >= 500 || res.status === 401;
		lastDetail = `${provider.name} API ${res.status}: ${providerErrorText(detail)}`;
		if (retryable && attempt < MAX_RETRIES) {
			await sleep(500 * (attempt + 1));
			continue;
		}
		throw new Error(lastDetail);
	}
	throw new Error(`${provider.name} API gagal setelah ${MAX_RETRIES + 1} percobaan: ${lastDetail}`);
}

/** Rantai penyedia aktif — hanya yang punya API key; Gemini dulu (lebih murah), lalu Groq. */
function buildProviders(): Provider[] {
	const providers: Provider[] = [];
	if (GEMINI_API_KEY) {
		providers.push({
			name: 'Gemini',
			url: GEMINI_URL,
			apiKey: GEMINI_API_KEY,
			models: [GEMINI_MODEL || GEMINI_DEFAULT_MODEL, ...(GEMINI_MODEL && GEMINI_MODEL !== GEMINI_DEFAULT_MODEL ? [GEMINI_DEFAULT_MODEL] : [])].filter(
				(model, index, all) => all.indexOf(model) === index
			)
		});
	}
	if (GROQ_API_KEY) {
		providers.push({
			name: 'Groq',
			url: GROQ_URL,
			apiKey: GROQ_API_KEY,
			models: [GROQ_MODEL || GROQ_DEFAULT_MODEL, ...(GROQ_MODEL && GROQ_MODEL !== GROQ_DEFAULT_MODEL ? [GROQ_DEFAULT_MODEL] : [])].filter(
				(model, index, all) => all.indexOf(model) === index
			)
		});
	}
	return providers;
}

async function extractWithProviders(
	imageDataUrl: string
): Promise<Omit<ReceiptExtraction, 'suggestedCategoryId'>> {
	const providers = buildProviders();
	if (providers.length === 0) {
		const err = new Error('GEMINI_API_KEY / GROQ_API_KEY belum diset.');
		(err as { code?: string }).code = 'E_GROQ_NOT_SET';
		throw err;
	}

	let lastErr: unknown = null;
	for (const provider of providers) {
		for (const model of provider.models) {
			let res: Response;
			try {
				res = await callProvider(provider, model, imageDataUrl);
			} catch (err) {
				if ((err as { code?: string }).code === 'E_MODEL_REJECTED') {
					// Model mati di penyedia ini — coba model berikutnya dalam rantai.
					console.error(`[receipts] ${err instanceof Error ? err.message : err} — mencoba model berikutnya.`);
					lastErr = err;
					continue;
				}
				// Error lain (quota/network/4xx) — lanjut ke penyedia berikutnya.
				console.error(`[receipts] ${provider.name} gagal: ${err instanceof Error ? err.message : err} — mencoba penyedia berikutnya.`);
				lastErr = err;
				break;
			}

			const payload = (await res.json().catch(() => null)) as AiVisionResponse | null;
			const choice = payload?.choices?.[0];
			const content = (choice?.message?.content ?? '').trim();
			if (!content) {
				// finish_reason=length → token habis (biasanya karena reasoning); beri pesan spesifik.
				const reason = choice?.finish_reason ?? 'unknown';
				lastErr = new Error(
					reason === 'length'
						? 'Balasan AI terpotong (token habis) — coba foto struk yang lebih sederhana.'
						: `${provider.name} tidak mengembalikan isi balasan.`
				);
				console.error(`[receipts] ${lastErr instanceof Error ? lastErr.message : lastErr} — mencoba penyedia berikutnya.`);
				break;
			}

			let parsed: Record<string, unknown>;
			try {
				parsed = parseAiJson(content);
			} catch {
				lastErr = new Error('Balasan AI bukan JSON yang valid.');
				(lastErr as { code?: string }).code = 'E_AI_BAD_JSON';
				console.error(`[receipts] ${provider.name}/${model}: balasan bukan JSON — mencoba penyedia berikutnya.`);
				break;
			}

			console.info(`[receipts] Ekstraksi sukses via ${provider.name}/${model}.`);
			return normalizeExtraction(parsed);
		}
	}
	throw lastErr instanceof Error ? lastErr : new Error('Ekstraksi struk gagal.');
}

/** Normalisasi + validasi hasil AI (pola `isValidAiResult_` di KEUANGAN BOT). */
function normalizeExtraction(parsed: Record<string, unknown>): Omit<ReceiptExtraction, 'suggestedCategoryId'> {
	const num = (v: unknown): number => {
		const n = Number(v);
		return Number.isFinite(n) ? n : 0;
	};
	const rawItems = Array.isArray(parsed.items) ? parsed.items : [];

	const extraction: Omit<ReceiptExtraction, 'suggestedCategoryId'> = {
		merchantName: typeof parsed.merchantName === 'string' && parsed.merchantName.trim() ? parsed.merchantName.trim() : '',
		transactionDate: typeof parsed.transactionDate === 'string' && !Number.isNaN(Date.parse(parsed.transactionDate))
			? new Date(parsed.transactionDate).toISOString()
			: new Date().toISOString(),
		items: rawItems.map((raw) => {
			const item = (raw ?? {}) as Record<string, unknown>;
			const quantity = num(item.quantity) || 1;
			const unitPrice = num(item.unitPrice);
			const discount = num(item.discount);
			const computed = quantity * unitPrice - discount;
			return {
				name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'Item tanpa nama',
				quantity,
				unitPrice,
				discount,
				subtotal: num(item.subtotal) || computed
			};
		}),
		tax: num(parsed.tax),
		discount: num(parsed.discount),
		total: num(parsed.total)
	};

	// Validasi silang: bila total kosong tapi item terbaca, hitung dari item.
	// (sum(item) + tax - discount) — jangan sampai transaksi tersimpan bernilai 0.
	if (extraction.total <= 0 && extraction.items.length > 0) {
		const computedTotal = extraction.items.reduce((sum, item) => sum + item.subtotal, 0) + extraction.tax - extraction.discount;
		if (computedTotal > 0) extraction.total = Math.round(computedTotal * 100) / 100;
	}

	// Struk tidak terbaca: tidak ada item dan tidak ada total — jangan balas kosong,
	// minta pengguna coba foto lain (ini penyebab "review" yang tidak muncul apa pun).
	if (extraction.items.length === 0 && extraction.total <= 0 && !extraction.merchantName) {
		const err = new Error('Struk tidak terbaca. Coba foto yang lebih jelas/datar.');
		(err as { code?: string }).code = 'E_RECEIPT_UNREADABLE';
		throw err;
	}
	if (!extraction.merchantName) extraction.merchantName = 'Tanpa merchant';

	return extraction;
}

/**
 * Ekstraksi struk memakai AI vision — rantai multi-penyedia Gemini → Groq —
 * fokus pada data struk: merchant, tanggal, rincian barang (nama, kuantitas,
 * harga, diskon), pajak, dan total.
 * Bila tidak ada API key penyedia yang diset, memakai data mock agar pengembangan tetap jalan.
 */
export async function parseReceipt(userId: string, imageDataUrl?: string): Promise<ReceiptExtraction> {
	const categories = await db`
		SELECT id, name FROM categories
		WHERE (user_id IS NULL OR user_id = ${userId}) AND type = 'EXPENSE'
		ORDER BY name
	`;
	const suggested = categories.find((c) => c.name === 'Belanja') ?? categories[0];

	if (!imageDataUrl || buildProviders().length === 0) {
		return mockExtraction(suggested?.id ?? null);
	}

	try {
		const extraction = await extractWithProviders(imageDataUrl);
		return { ...extraction, suggestedCategoryId: suggested?.id ?? null };
	} catch (err) {
		console.error('[receipts] Ekstraksi struk gagal:', err instanceof Error ? err.message : err);
		throw err;
	}
}
