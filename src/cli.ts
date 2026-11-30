#!/usr/bin/env node
import { Command } from 'commander'
import { info } from './commands/info.js'
import {
  installCommand,
  runHook,
  uninstallCommand,
} from './commands/install.js'
import {
  filesCommand,
  linksCommand,
  recentCommand,
  searchCommand,
  showCommand,
  statusCommand,
} from './commands/read.js'
import {
  printExport,
  printIndex,
  runEmbed,
  runExport,
  runImportChatGPT,
  runIndex,
  withSyncLock,
  runSync,
} from './commands/sync.js'

const int = (v: string) => Number.parseInt(v, 10)

function readOptions(cmd: Command): Command {
  return cmd
    .option(
      '--source <source>',
      'Only this source: claude_code, codex, antigravity, chatgpt.',
    )
    .option('--project <slug>', 'Only this project (owner/repo or repo).')
    .option(
      '--since <when>',
      'Only conversations active since 7d, 2w, 3m or a date.',
    )
    .option('-n, --limit <n>', 'Maximum results.', int)
    .option('--json', 'Print JSON.')
}

export function buildProgram(): Command {
  const program = new Command()
  program
    .name('agent-history')
    .description(
      'Sync agent conversations across Macs through iCloud Drive and search them locally.',
    )
    .version('0.2.0')

  program
    .command('sync')
    .description(
      "Export this Mac's new conversations to iCloud, then update the local index from every Mac.",
    )
    .option('--session <id>', 'Only this session or thread id.')
    .option('--no-embed', 'Skip embedding new chunks for semantic search.')
    .option('--quiet', 'Print nothing unless something fails.')
    .option('--verbose', 'Log progress.')
    .action(
      async (o: {
        session?: string
        embed: boolean
        quiet?: boolean
        verbose?: boolean
      }) => {
        await runSync(o)
      },
    )

  program
    .command('export')
    .description("Export this Mac's new conversations to the iCloud mirror.")
    .option('--source <source>', 'Only claude_code, codex or antigravity.')
    .option('--session <id>', 'Only this session or thread id.')
    .option('--limit <n>', 'Stop after this many changed transcripts.', int)
    .option('--dry-run', 'Read and trim everything, but write nothing.')
    .option('--verbose', 'Log progress.')
    .action(
      async (o: {
        session?: string
        limit?: number
        dryRun?: boolean
        verbose?: boolean
      }) => {
        printExport(await withSyncLock(() => runExport(o)))
      },
    )

  program
    .command('embed')
    .description(
      'Embed new chunks for semantic search with the local MLX model.',
    )
    .option('--limit <n>', 'Embed at most this many chunks.', int)
    .option('--verbose', 'Log progress.')
    .action(async (o: { limit?: number; verbose?: boolean }) => {
      const n = await withSyncLock(() => runEmbed(o))
      console.log(`embed: ${n} chunks embedded`)
    })

  program
    .command('import-chatgpt <export>')
    .description(
      'Import a ChatGPT data export (the zip from Settings > Data controls > Export, its folder, or conversations.json).',
    )
    .option('--dry-run', 'Read and trim everything, but write nothing.')
    .action(async (input: string, o: { dryRun?: boolean }) => {
      const r = await withSyncLock(() => runImportChatGPT(input, o))
      console.log(
        `chatgpt: ${r.imported} of ${r.conversations} conversations imported (${r.unchanged} unchanged), ${r.messages} messages, ${r.redactions} redactions`,
      )
      if (r.index) {
        printIndex(r.index)
      }
    })

  program
    .command('index')
    .description('Update the local search index from every Mac in the mirror.')
    .option('--rebuild', 'Delete the index and rebuild it from the mirror.')
    .option('--verbose', 'Log progress.')
    .action(async (o: { rebuild?: boolean; verbose?: boolean }) => {
      printIndex(await withSyncLock(() => runIndex(o)))
    })

  readOptions(
    program
      .command('search <query...>')
      .description(
        'Search conversations. Words must all match; use "phrases", OR, -word and prefix*.',
      )
      .option(
        '--events',
        'List matching messages and tool calls instead of conversations.',
      )
      .option(
        '--dialogue',
        'With --events: only what people and assistants wrote.',
      )
      .option(
        '--exact',
        'Exact substring match on what people and assistants wrote.',
      )
      .option(
        '--semantic',
        'Also match by meaning, using the local embedding model.',
      ),
  ).action(async (query: string[], o) => searchCommand(query.join(' '), o))

  program
    .command('show <conversation>')
    .description(
      'Print a conversation as Markdown. Takes an index id (#123) or a source session id.',
    )
    .option('--turns <range>', 'Only turns N or N-M.')
    .option('--tools', 'Include tool calls and their output previews.')
    .option('--reasoning', 'Include reasoning.')
    .option('--meta', 'Include injected context such as system reminders.')
    .option(
      '--max-output <n>',
      'Characters of tool output to show per call.',
      int,
    )
    .option('--json', 'Print JSON.')
    .action((ref: string, o) => showCommand(ref.replace(/^#/, ''), o))

  readOptions(
    program.command('recent').description('Most recent conversations.'),
  ).action((o) => recentCommand(o))

  readOptions(
    program
      .command('files <fragment>')
      .description(
        'Files conversations read, wrote or produced, by path fragment.',
      )
      .option('--stored', 'Only files whose content is in the mirror.')
      .option(
        '--copy-to <dir>',
        'Copy the stored files that match into a folder.',
      ),
  ).action((fragment: string, o) => filesCommand(fragment, o))

  readOptions(
    program
      .command('links [text]')
      .description(
        'Pull requests, published artifacts and Google Docs, Sheets and Slides.',
      )
      .option('--kind <kind>', 'pull_request, artifact, cloud_file or url.'),
  ).action((text: string | undefined, o) => linksCommand(text, o))

  program
    .command('status')
    .description('Where the mirror and index are, and what they hold.')
    .option('--json', 'Print JSON.')
    .action((o: { json?: boolean }) => statusCommand(o))

  program
    .command('install')
    .description(
      'Run sync once a day and after each Claude Code turn, and link the skill.',
    )
    .option('--at <HH:MM>', 'Time of the daily sync.', '09:00')
    .option('--yes', 'Apply. Without it, only print what would change.')
    .action((o: { yes?: boolean; at?: string }) => installCommand(o))

  program
    .command('uninstall')
    .description(
      'Remove the schedule, the Claude Code hook and the skill links.',
    )
    .option('--yes', 'Apply. Without it, only print what would change.')
    .action((o: { yes?: boolean }) => uninstallCommand(o))

  program
    .command('hook')
    .description(
      'Claude Code Stop hook: start a background sync of the session on stdin.',
    )
    .action(async () => runHook())

  program
    .command('info')
    .description('Print setup guidance.')
    .action(() => info())

  return program
}

async function main(): Promise<void> {
  try {
    await buildProgram().parseAsync(process.argv)
  } catch (err) {
    console.error(
      `agent-history: ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exitCode = 1
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  /\/(cli|agent-history)(\.[mc]?[jt]s)?$/.test(process.argv[1])

if (invokedDirectly) {
  void main()
}
