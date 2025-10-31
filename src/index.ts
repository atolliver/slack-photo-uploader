export default {
	async fetch(request: Request, env: Env): Promise<Response> {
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
				if (!f.mimetype.startsWith('image/') || event.channel !== env.SLACK_CHANNEL_ID) continue;

				const key = `file_${f.id}`;
				const alreadyProcessed = await env.PROCESSED_FILES.get(key);
				if (alreadyProcessed) {
					console.log(`Skipping duplicate file: ${f.id}`);
					continue;
				}

				await env.PROCESSED_FILES.put(key, '1', { expirationTtl: 86400 });

				await uploadToDrive(f.url_private_download, f.name, f.created, env);
			}
		}

		return new Response('OK');
	},
};

async function uploadToDrive(fileUrl: string, originalName: string, timestamp: number, env: Env) {
	const fileResp = await fetch(fileUrl, {
		headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
	});

	if (!fileResp.ok) {
		console.error(`Failed to fetch ${originalName}: ${fileResp.status}`);
		return;
	}

	const blob = await fileResp.blob();
	const formattedDate = formatTimestamp(timestamp);
	const renamedFile = `${formattedDate} - ${originalName}`;

	const accessToken = await getGoogleAccessToken(env);

	const metadata = { name: renamedFile, parents: [env.GOOGLE_FOLDER_ID] };
	const form = new FormData();
	form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
	form.append('file', blob);

	const uploadResp = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
		method: 'POST',
		headers: { Authorization: `Bearer ${accessToken}` },
		body: form,
	});

	if (!uploadResp.ok) {
		console.error(`Drive upload failed for ${renamedFile}: ${uploadResp.status}`);
	}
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
	const cleanTime = timePart.replace(' ', '').toUpperCase();
	return `${mdy} ${cleanTime}`;
}

async function getGoogleAccessToken(env: Env): Promise<string> {
	const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			client_id: env.GOOGLE_CLIENT_ID,
			client_secret: env.GOOGLE_CLIENT_SECRET,
			refresh_token: env.GOOGLE_REFRESH_TOKEN,
			grant_type: 'refresh_token',
		}),
	});

	if (!tokenResp.ok) {
		throw new Error(`Failed to refresh Google access token: ${tokenResp.status}`);
	}

	const tokenData = await tokenResp.json();
	return tokenData.access_token;
}

export interface Env {
	SLACK_BOT_TOKEN: string;
	SLACK_CHANNEL_ID: string;
	GOOGLE_FOLDER_ID: string;
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	GOOGLE_REFRESH_TOKEN: string;
	PROCESSED_FILES: KVNamespace;
}
