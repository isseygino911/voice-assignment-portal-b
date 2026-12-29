// Open editors per document, told about new versions and cursors over Server-Sent Events.
// shortcut: held in this process, so run one server instance. Move to a shared bus before adding more.
const rooms = new Map();
const PING_MS = 10_000;

const write = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

// `isAllowed` is asked again with every ping: the person may have signed out, or an admin may have changed their access.
const join = (documentId, { userId, isAllowed }, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  const room = rooms.get(documentId) ?? new Set();
  const check = async () => {
    try {
      if (!(await isAllowed())) res.end();
    } catch (err) {
      console.error(`Could not check access to a live document: ${err.message}`); // the next ping tries again
    }
  };
  const member = { res, userId, check };
  rooms.set(documentId, room.add(member));
  // The first ping opens the stream through proxies that wait for data. Later ones tell the page the line is alive.
  write(res, 'ping', null);
  const timer = setInterval(() => {
    write(res, 'ping', null);
    check();
  }, PING_MS);
  res.on('close', () => {
    clearInterval(timer);
    room.delete(member);
    if (!room.size) rooms.delete(documentId);
  });
};

const send = (documentId, event, data) => {
  for (const { res } of rooms.get(documentId) ?? []) write(res, event, data);
};

// Closes this person's streams that they may no longer have, without waiting for the next ping.
const recheck = (userId) =>
  Promise.all([...rooms.values()].flatMap((room) => [...room]).filter((member) => member.userId === userId).map((member) => member.check()));

export { join, send, recheck };
