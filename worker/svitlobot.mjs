import { DurableObject } from 'cloudflare:workers';
import { createLock, tick, handle } from '../lib/svitlobot.mjs';

export class SvitloBotPinger extends DurableObject {
  // Not blockConcurrencyWhile around the whole call: while one call waits for the end of the cooldown,
  // a new status from C# must get in. The lock guards only the short steps on the storage.
  lock = createLock();

  async run(status) {
    return tick(this.env, this.ctx.storage, status, { lock: this.lock });
  }
}

export default { fetch: handle };
