import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
	DB_HOST: {
		schema: (value) => value
	},
	DB_PORT: {
		schema: (value) => (value ? Number(value) : undefined)
	},
	DB_USER: {
		schema: (value) => value
	},
	DB_PASSWORD: {
		schema: (value) => value
	},
	DB_NAME: {
		schema: (value) => value
	},
	DB_SSL: {
		schema: (value) => value
	},
	DEMO_USER_ID: {
		schema: (value) => value
	},
	ADMIN_EMAILS: {
		schema: (value) => value
	},
	AUTH_SECRET: {
		schema: (value) => value
	},
	/** API key Google Gemini untuk ekstraksi struk (utama; opsional — tanpa ini lanjut ke Groq/mock). */
	GEMINI_API_KEY: {
		schema: (value) => value
	},
	/** Model vision Gemini, default gemini-2.5-flash (endpoint OpenAI-compatible). */
	GEMINI_MODEL: {
		schema: (value) => value
	},
	/** API key Groq untuk ekstraksi struk (fallback bila Gemini gagal/tidak diset). */
	GROQ_API_KEY: {
		schema: (value) => value
	},
	/** Model vision Groq, default qwen/qwen3.8-27b (model lama llama-4-scout sudah dihentikan Groq). */
	GROQ_MODEL: {
		schema: (value) => value
	}
});
