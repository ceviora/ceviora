// A bcrypt thread that throws at startup (before it listens): the pool sees an `error` event
throw new Error('thread startup failure');
