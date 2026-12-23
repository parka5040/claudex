import { atom, read } from 'claude-code'
import type { On } from 'claude-code'
const registryState = atom({ plugin: 'claudex', key: 'registry' } as const, { session: '', labels: [], entries: {} })

export const WORKERS_PANE = 'claudex-workers'

export function registerWorkersPane(on: On): void {
  on('ui.render', { component: 'Pane', requestId: WORKERS_PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const { entries } = await read($, registryState)
    const workers = Object.entries(entries).filter(([, agent]) => agent.state !== 'done')
    const now = await $.clock.now()
    const width = Math.max(16, e.props.bodyColumns)
    const fit = (text: string) => text.length <= width ? text : `${text.slice(0, width - 3)}...`
    return (
      <Box flexDirection="column">
        {workers.length === 0 && <Text dimColor>No live workers.</Text>}
        {workers.map(([id, agent]) => {
          const elapsed = Math.max(0, Math.floor((now - agent.started) / 1000))
          const cwd = agent.cwd.split('/').filter(Boolean).at(-1)?.replace(/[\x00-\x1f\x7f-\x9f]/g, '?') ?? '?'
          return <Text key={id}>{fit(`${agent.tier} ${agent.label} ${agent.state} ${elapsed}s ${cwd}`)}</Text>
        })}
        <Button key="close" label="Close" role="dismiss" onPress={() => $.ui.close({ id: WORKERS_PANE })} />
      </Box>
    )
  })
}
