import { handleFile } from './index';
import type { Env } from './index';

type RetroPayload = {
	channel: string;
	fromDate: number;
	toDate: number;
	cursor?: string;
};

export async function runRetroUploadPage(payload: RetroPayload, env: Env) {
	const start = Date.now();
	const { channel, fromDate, toDate, cursor } = payload;

	console.log(`Retro: channel=${channel} cursor=${cursor ?? 'start'}`);

	let url = `https://slack.com/api/files.list?channel=${channel}&ts_from=${fromDate}&ts_to=${toDate}&limit=10`;

	if (cursor) {
		url += `&cursor=${encodeURIComponent(cursor)}`;
	}

	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
	});

	const data: any = await res.json();

	if (!data.ok) {
		console.error(`Retro Slack API error: ${data.error}`);
		return;
	}

	if (!data.files?.length) {
		console.log('Retro: no files returned.');
		return;
	}

	const BATCH_SIZE = 3;
	const MAX_FILES_PER_RUN = 9;
	const files = data.files.slice(0, MAX_FILES_PER_RUN);
	console.log(`Retro page: ${data.files.length} files (processing ${files.length})`);

	for (let i = 0; i < files.length; i += BATCH_SIZE) {
		if (Date.now() - start > 20000) break;
		const batch = files.slice(i, i + BATCH_SIZE);

		await Promise.all(
			batch.map((f: any) => {
				if (!f.channels?.includes(channel)) return;

				return handleFile(
					{
						channel,
						ts: null,
						isRetro: true,
					},
					f,
					env,
				);
			}),
		);
	}

	console.log('Retro page complete');

	const nextCursor = data.response_metadata?.next_cursor;

	let cursorForNextRun = cursor;

	if (data.files.length <= MAX_FILES_PER_RUN) {
		cursorForNextRun = nextCursor;
	}

	if (cursorForNextRun) {
		const nextPayload: RetroPayload = {
			channel,
			fromDate,
			toDate,
			cursor: cursorForNextRun,
		};

		await fetch(`${env.WORKER_URL}/retro-page`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(nextPayload),
		});
	} else {
		console.log('Retro: finished all pages.');
	}
}
