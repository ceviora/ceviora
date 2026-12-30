// `ceviora-check | head` closes the pipe before everything is written. Node then raises EPIPE, and the command would end
// with a stack trace. Here the rest of the output is dropped, and the command goes on: its exit code must still say
// what it found.

/** Ignores a reader that has left. Any other error of the stream is thrown, as without a listener. */
export function ignoreClosedPipe(streams = [process.stdout, process.stderr]) {
  for (const stream of streams)
    stream.on('error', error => {
      if (error?.code !== 'EPIPE') throw error;
    });
}
