type Session = Record<string, any>;

interface SessionClient {
    loadToken(oauth1: unknown, oauth2: unknown): void | Promise<void>;
    getUserProfile(): Promise<{ fullName?: string } | undefined>;
    login(): Promise<unknown>;
    exportToken(): Session;
}

const networkCodes = new Set([
    'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH',
    'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ERR_NETWORK', 'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN'
]);

type RequestFailure = {
    config?: { url?: string; method?: string; _retry?: boolean };
    response?: { status?: number; data?: { error?: string } };
    code?: string;
    cause?: { code?: string; syscall?: string };
    syscall?: string;
};

const transientReadCodes = new Set(['ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

export class GarminCNFailure extends Error {
    constructor(message: string, readonly canRenew = false, readonly retryProfile = false) {
        super(message);
        this.name = 'GarminCNFailure';
    }
}

// @gooin/garmin-connect 1.7.6 otherwise discards network codes and can log raw
// response bodies. Keep its 401 refresh logic, without exposing request details.
export function preserveGarminCNRequestErrors(http: {
    handleResponseError?: (error: RequestFailure) => Promise<unknown>;
} | undefined): void {
    if (!http || typeof http.handleResponseError !== 'function') {
        throw new GarminCNFailure('Garmin CN: unsupported HTTP client; check the locked dependency');
    }
    const handle = http.handleResponseError.bind(http);
    http.handleResponseError = async (error) => {
        let host: string | undefined;
        let exchange = false;
        let profile = false;
        try {
            const url = new URL(error?.config?.url ?? '');
            host = url.hostname;
            exchange = url.pathname.endsWith('/exchange/user/2.0');
            profile = host === 'connectapi.garmin.cn' && url.pathname === '/userprofile-service/socialProfile';
        } catch {
            // No absolute URL available; never log the raw URL.
        }
        const status = error?.response?.status;
        const code = [error?.cause?.code, error?.code].find(value => value && networkCodes.has(value));
        const invalidGrant = exchange && status === 400 && error.response?.data?.error === 'invalid_grant';
        const rejected = invalidGrant || (status === 401 && (exchange || !!error?.config?._retry));
        const syscall = [error?.cause?.syscall, error?.syscall].find(value =>
            value && ['connect', 'getaddrinfo', 'read', 'write'].includes(value));
        const retryProfile = !status && profile && error.config?.method === 'get' &&
            !!code && transientReadCodes.has(code);
        const detail = [host, status ? `HTTP ${status}` : undefined, syscall, code].filter(Boolean).join(' ');
        if (status === 401 && !exchange && !error.config?._retry) {
            try {
                return await handle(error);
            } catch (failure) {
                if (failure instanceof GarminCNFailure) throw failure;
                // An initial 401 is not a final auth rejection if refreshing failed.
                throw new GarminCNFailure(`Garmin CN: OAuth2 refresh failed${detail ? ` after ${detail}` : ''}`);
            }
        }
        throw new GarminCNFailure(`Garmin CN: ${exchange ? 'OAuth2 exchange' : profile ? 'profile' : 'request'} failed${detail ? ` (${detail})` : ''}`, rejected, retryProfile);
    };
}

export async function connectGarminCN<T extends SessionClient>(
    createClient: () => T,
    saved: Session | undefined,
    persist: (tokens: Session, replace: boolean) => Promise<void>,
    log: (message: string) => void = () => {},
    wait: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))
): Promise<T> {
    async function verify(client: T) {
        for (let attempt = 0; ; attempt++) {
            try {
                if (!(await client.getUserProfile())?.fullName) {
                    throw new GarminCNFailure('Garmin CN: profile verification failed');
                }
                return;
            } catch (failure) {
                if (!(failure instanceof GarminCNFailure && failure.retryProfile) || attempt >= 2) throw failure;
                log(`Garmin CN: profile transport failed; retry ${attempt + 1}/2`);
                await wait(750 * (attempt + 1));
            }
        }
    }

    if (saved?.oauth1?.oauth_token && saved.oauth1.oauth_token_secret && saved?.oauth2?.access_token) {
        const client = createClient();
        try {
            await client.loadToken(saved.oauth1, saved.oauth2);
            await verify(client);
        } catch (failure) {
            if (!(failure instanceof GarminCNFailure && failure.canRenew)) throw failure;
            log('Garmin CN: saved session rejected; renewing once');
            return loginFresh();
        }

        const tokens = client.exportToken();
        if (JSON.stringify(tokens.oauth1) !== JSON.stringify(saved.oauth1) ||
            JSON.stringify(tokens.oauth2) !== JSON.stringify(saved.oauth2)) {
            await persist(tokens, true);
        }
        return client;
    }

    return loginFresh();

    async function loginFresh() {
        const client = createClient();
        await client.login();
        await verify(client);
        await persist(client.exportToken(), !!saved);
        return client;
    }
}
