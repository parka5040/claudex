import type { Register } from 'claude-code'
import { registerAgents } from './agents.ts'
import { registerAdversary } from './adversary.tsx'
import { registerApproval } from './approve.ts'
import { registerCommands } from './commands.ts'
import { registerConfinement } from './confine.ts'
import { registerWorkersPane } from './panes.tsx'
import { registerSession } from './session.ts'
import { registerSteps } from './step.ts'

export const register: Register = on => {
  registerSession(on)
  registerCommands(on)
  registerWorkersPane(on)
  registerAgents(on)
  registerAdversary(on)
  registerSteps(on)
  registerApproval(on)
  registerConfinement(on)
}
