import { syncGarminCN2GarminGlobal } from './utils/garmin_cn';
import { GarminCNFailure } from './utils/garmin_cn_session';

const axios = require('axios');
const core = require('@actions/core');

async function main(): Promise<void> {
    try {
        await syncGarminCN2GarminGlobal();
    } catch (error) {
        const message = error instanceof GarminCNFailure
            ? error.message
            : 'Garmin CN → Global: sync failed';
        core.setFailed(message);

        // Credentials and raw Garmin errors must not appear in logs or Bark.
        const key = process.env.BARK_KEY;
        if (key) {
            try {
                const title = encodeURIComponent('Garmin CN → Global');
                const body = encodeURIComponent('同步失败，请查看 GitHub Actions 日志');
                await axios.get(`https://api.day.app/${encodeURIComponent(key)}/${title}/${body}`, { timeout: 3000 });
            } catch {
                core.warning('Garmin sync: Bark notification failed');
            }
        }
    }
}

void main();
