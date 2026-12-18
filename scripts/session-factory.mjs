// Detached test and validation sessions use the kernel's own event checks and surface replay.
export async function sessionFactory(load) {
  const { Session, checkSessionLog } = await load('dsh-session')
  if (Session?.create) return Session

  // In 0.3, Session moved to the store and takes a separate data view.
  const { Session: StoredSession } = await load('dsh-session-store')
  const { ArraySessionData, SessionDataService } = await load('dsh-session-data')
  const { Context } = await load('cordis')
  const ctx = new Context()
  await ctx.plugin(SessionDataService)
  return {
    create(id, events, header, inheritedEventCount) {
      const log = checkSessionLog(id, header, events, inheritedEventCount, 'snapshot')
      return StoredSession.fromData(new ArraySessionData(log, ctx.sessionData), { mode: 'create' })
    }
  }
}
