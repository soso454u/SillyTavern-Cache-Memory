// Session-local. Identities come from the API client and do not include API keys.
export class ModelList {
    constructor(client) {
        this.client = client;
        this.requests = new Map();
        this.cache = new Map();
        this.timer = null;
    }

    cancelScheduled() {
        clearTimeout(this.timer);
        this.timer = null;
    }

    afterKeyChange(identity, refresh) {
        this.cancelScheduled();
        if (this.requests.has(identity)) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            if (this.client.modelListIdentity() === identity) refresh();
        }, 400);
    }

    request(identity, manual) {
        this.cancelScheduled();
        const previous = this.requests.get(identity);
        if (previous && (previous.pending || !manual)) return null;
        const state = { pending: true };
        this.requests.set(identity, state);
        state.promise = this.client.listModels().then(result => {
            if (result.source !== 'unavailable' && result.models.length) this.cache.set(identity, result.models);
            return result;
        }).finally(() => {
            state.pending = false;
            state.promise = null;
        });
        return state.promise;
    }
}
