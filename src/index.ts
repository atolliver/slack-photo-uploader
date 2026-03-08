import { runRetroUploadPage } from './retro_uploader';

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === 'POST' && url.pathname === '/retro') {
			const body = await request.text();
			const params = new URLSearchParams(body);

			const channel = params.get('channel_id');
			const text = params.get('text') || '';

			if (!channel) {
				return new Response(
					JSON.stringify({
						response_type: 'ephemeral',
						text: 'Retro upload failed: channel_id missing.',
					}),
					{ headers: { 'Content-Type': 'application/json' } },
				);
			}

			let fromDate;

			if (text) {
				fromDate = Math.floor(new Date(text).getTime() / 1000);
			} else {
				fromDate = Math.floor((Date.now() - 48 * 60 * 60 * 1000) / 1000);
			}

			const toDate = Math.floor(Date.now() / 1000);

			ctx.waitUntil(
				runRetroUploadPage(
					{
						channel,
						fromDate,
						toDate,
					},
					env,
				),
			);
			let message;

			if (text) {
				const formattedDate = new Date(text).toLocaleDateString('en-US', {
					year: 'numeric',
					month: 'long',
					day: 'numeric',
				});
				message = `Retro upload started from ${formattedDate}.`;
			} else {
				message = 'Retro upload started for the last 48 hours.';
			}

			return new Response(
				JSON.stringify({
					response_type: 'ephemeral',
					text: message,
				}),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				},
			);
		}
		if (request.method === 'POST' && url.pathname === '/retro-page') {
			const payload = await request.json() as any;
			ctx.waitUntil(runRetroUploadPage(payload, env));
			return new Response('OK');
		}
		if (request.method === 'GET' && url.pathname === '/test') {
			try {
				const accessToken = await getGoogleAccessToken(env);

				const metadata = {
					name: 'test-upload.txt',	
					parents: [env.GOOGLE_FOLDER_ID],
				};

				const form = new FormData();
				form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
				form.append('file', new Blob(['hello world'], { type: 'text/plain' }));

				const uploadResp = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true', {
					method: 'POST',
					headers: { Authorization: `Bearer ${accessToken}` },
					body: form,
				});

				const bodyText = await uploadResp.text();

				return new Response('Google Drive response:\n' + 'Status: ' + uploadResp.status + '\n\n' + bodyText, {
					status: 200,
					headers: { 'Content-Type': 'text/plain' },
				});
			} catch (err: any) {
				return new Response('Test failed:\n' + (err?.message || err), { status: 500, headers: { 'Content-Type': 'text/plain' } });
			}
		}

		const retryReason = request.headers.get('X-Slack-Retry-Reason');
		if (retryReason) return new Response('Retry ignored');

		let body: any;
		try {
			body = await request.json();
		} catch {
			return new Response('Invalid JSON', { status: 400 });
		}

		if (body.type === 'url_verification') {
			return new Response(body.challenge);
		}

		const event = body.event;

		if (event?.type === 'message' && event?.files) {
			for (const f of event.files) {
				if (!isAllowedChannel(env, event.channel)) continue;
				ctx.waitUntil(handleFile(event, f, env));
			}
		}
		return new Response('OK');
	},
};

function isAllowedChannel(env: Env, channelId: string): boolean {
	// If no allowlist is set, allow all channels (recommended once stable)
	const raw = (env.SLACK_CHANNEL_ALLOWLIST || '').trim();
	if (!raw) return true;

	const allowed = raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	return allowed.includes(channelId);
}

export async function handleFile(event: any, file: any, env: Env) {
	const isRetro = !!event?.isRetro;
	console.log(`Processing ${file.name} (${file.mimetype})`);

	if (!file.mimetype?.startsWith('image/') && !file.mimetype?.startsWith('video/')) {
		console.log(`Skipping unsupported type: ${file.name}`);
		if (!isRetro && event.ts) await addSlackReaction(env, event.channel, event.ts, 'no_entry_sign');
		return;
	}

	const dedupeKey = `${event.channel}:${file.id}`;
	const alreadyProcessed = await env.PROCESSED_FILES.get(dedupeKey);

	if (alreadyProcessed) {
		console.log(`Skipping duplicate file: ${dedupeKey}`);
		return;
	}
	try {
		await uploadToDriveWithRetry(file, env);
		await env.PROCESSED_FILES.put(dedupeKey, '1', {
			expirationTtl: 60 * 60 * 24 * 30,
		});

		if (!isRetro && event.ts) await replaceReaction(env, event.channel, event.ts, 'warning', 'white_check_mark');
		console.log(`Successfully uploaded ${file.name}`);
	} catch (err) {
		console.error(`Upload failed for ${file.name}:`, err);
		if (!isRetro && event.ts) {
			await addSlackReaction(env, event.channel, event.ts, 'warning');
			await notifyFailure(env, event.channel, event.ts, file.name, err, env.SLACK_ADMIN_USER);
		}
	}
}

async function addSlackReaction(env: Env, channel: string, timestamp: string, emoji: string) {
	if (!timestamp) return;

	const res = await fetch('https://slack.com/api/reactions.add', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
		},
		body: JSON.stringify({ channel, timestamp, name: emoji }),
	});

	const data: any = await res.json();
	console.log(`Reaction response for ${emoji}:`, JSON.stringify(data));

	if (!data.ok && data.error !== 'already_reacted') {
		console.error(`Slack reaction failed: ${data.error}`);
	}
}

async function replaceReaction(env: Env, channel: string, timestamp: string, oldEmoji: string, newEmoji: string) {
	if (!timestamp) return;

	await fetch('https://slack.com/api/reactions.remove', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
		},
		body: JSON.stringify({ channel, timestamp, name: oldEmoji }),
	});

	await addSlackReaction(env, channel, timestamp, newEmoji);
}

async function notifyFailure(env: Env, channel: string, thread_ts: string, filename: string, err: any, adminId: string) {
	if (!thread_ts) return;

	const text = `⚠️ Upload failed for *${filename}*. <@${adminId}>, please check logs.\n\`\`\`${err?.message || err}\`\`\``;

	const res = await fetch('https://slack.com/api/chat.postMessage', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
		},
		body: JSON.stringify({
			channel,
			text,
			thread_ts,
			unfurl_links: false,
			unfurl_media: false,
		}),
	});

	const data: any = await res.json();
	if (!data.ok) console.error(`Failed to send thread reply: ${data.error}`);
}

async function uploadToDriveWithRetry(file: any, env: Env, attempt = 1): Promise<void> {
	const MAX_RETRIES = 5;

	try {
		await uploadToDrive(file.url_private_download, file.name, file.created, env);
	} catch (err: any) {
		const retry = err.message?.includes('500') || err.message?.includes('429') || err.message?.includes('network');

		if (retry && attempt < MAX_RETRIES) {
			const delay = Math.pow(2, attempt) * 1000;
			console.log(`Retrying upload (${attempt}) for ${file.name} after ${delay}ms`);

			await new Promise((r) => setTimeout(r, delay));

			return uploadToDriveWithRetry(file, env, attempt + 1);
		}

		throw err;
	}
}

async function uploadToDrive(fileUrl: string, originalName: string, timestamp: number, env: Env): Promise<void> {
	const slackResp = await fetch(fileUrl, {
		headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
	});

	if (!slackResp.ok) throw new Error(`Failed to fetch from Slack: ${slackResp.status}`);

	const blob = await slackResp.blob();
	const renamedFile = `${formatTimestamp(timestamp)} - ${originalName}`;
	const accessToken = await getGoogleAccessToken(env);

	const metadata = { name: renamedFile, parents: [env.GOOGLE_FOLDER_ID] };

	const form = new FormData();
	form.append(
		'metadata',
		new Blob([JSON.stringify(metadata)], {
			type: 'application/json',
		}),
	);
	form.append('file', blob);

	const uploadResp = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true', {
		method: 'POST',
		headers: { Authorization: `Bearer ${accessToken}` },
		body: form,
	});

	if (!uploadResp.ok) {
		const text = await uploadResp.text();
		throw new Error(`Drive upload failed: ${uploadResp.status}: ${text}`);
	}
}

let cachedGoogleToken: { token: string; expMs: number } | null = null;

async function getGoogleAccessToken(env: Env): Promise<string> {
	if (cachedGoogleToken && Date.now() < cachedGoogleToken.expMs - 60_000) {
		return cachedGoogleToken.token;
	}

	const res = await fetch('https://oauth2.googleapis.com/token', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			client_id: env.GOOGLE_CLIENT_ID,
			client_secret: env.GOOGLE_CLIENT_SECRET,
			refresh_token: env.GOOGLE_REFRESH_TOKEN,
			grant_type: 'refresh_token',
		}),
	});

	const text = await res.text();
	if (!res.ok) {
		throw new Error(`Failed to refresh Google access token: ${res.status}: ${text}`);
	}

	const data: any = JSON.parse(text) as { access_token?: string; expires_in?: number };
	if (!data.access_token) throw new Error(`Google token response missing access_token: ${text}`);

	const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 3600;
	cachedGoogleToken = { token: data.access_token, expMs: Date.now() + expiresInSec * 1000 };
	return data.access_token;
}

function formatTimestamp(ts: number): string {
	const date = new Date(ts * 1000);

	const options: Intl.DateTimeFormatOptions = {
		timeZone: 'America/Chicago',
		year: '2-digit',
		month: '2-digit',
		day: '2-digit',
		hour: 'numeric',
		minute: '2-digit',
		hour12: true,
	};

	const formatted = new Intl.DateTimeFormat('en-US', options).format(date);
	const [mdy, timePart] = formatted.split(', ');
	return `${mdy} ${timePart.replace(' ', '').toUpperCase()}`;
}

export interface Env {
	SLACK_BOT_TOKEN: string;
	SLACK_ADMIN_USER: string;

	SLACK_CHANNEL_ALLOWLIST?: string;

	GOOGLE_FOLDER_ID: string;
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	GOOGLE_REFRESH_TOKEN: string;

	PROCESSED_FILES: KVNamespace;
	WORKER_URL: string;
}
