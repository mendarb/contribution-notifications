import { Octokit } from "@octokit/rest"
import { type MessageCreateOptions, WebhookClient } from "discord.js"
import { getRepos } from "../lib/getRepos"

const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN })

const discordWebhook = new WebhookClient({
  url: process.env.ISSUES_DISCORD_WEBHOOK_URL || "",
})

interface Issue {
  number: number
  title: string
  html_url: string
  user: {
    login: string
  }
  created_at: string
  labels: Array<{ name?: string } | string>
}

async function getRecentIssues(repo: string): Promise<Issue[]> {
  const [owner, repoName] = repo.split("/")
  const sixtyMinutesAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()

  const { data } = await octokit.issues.listForRepo({
    owner,
    repo: repoName,
    state: "open",
    since: sixtyMinutesAgo,
    sort: "created",
    direction: "desc",
  })

  return data.filter(
    (issue) =>
      !issue.pull_request &&
      new Date(issue.created_at) >= new Date(sixtyMinutesAgo),
  ) as Issue[]
}

/**
 * Extract bounty amount from an issue's labels or comments.
 * Algora bot typically adds labels like "💎 Bounty: $50" and posts
 * comments containing bounty amounts.
 */
async function getIssueBounty(
  repo: string,
  issue: Issue,
): Promise<string | null> {
  // First, check labels for bounty information (e.g. "💎 Bounty: $50")
  for (const label of issue.labels) {
    const labelName = typeof label === "string" ? label : label.name
    if (!labelName) continue
    const bountyMatch = labelName.match(/\$[\d,]+/)
    if (bountyMatch) {
      return bountyMatch[0]
    }
  }

  // If no bounty label found, check comments from Algora bot
  const [owner, repoName] = repo.split("/")
  try {
    const { data: comments } = await octokit.issues.listComments({
      owner,
      repo: repoName,
      issue_number: issue.number,
      per_page: 50,
    })

    for (const comment of comments) {
      const isAlgoraBot =
        comment.user?.login?.toLowerCase().includes("algora") ?? false
      if (isAlgoraBot && comment.body) {
        const bountyMatch = comment.body.match(/\$[\d,]+/)
        if (bountyMatch) {
          return bountyMatch[0]
        }
      }
    }
  } catch (error) {
    console.warn(`Failed to fetch comments for ${repo}#${issue.number}:`, error)
  }

  return null
}

async function notifyDiscord(
  issues: Array<{ issue: Issue; bounty: string | null }>,
  repo: string,
) {
  if (issues.length === 0) return

  const issueLines = issues
    .map(({ issue, bounty }) => {
      const bountyTag = bounty ? ` [Bounty: ${bounty}]` : ""
      return `• #${issue.number} ${issue.title}${bountyTag} by ${issue.user.login} - <${issue.html_url}>`
    })
    .join("\n")

  const messageContent = `New issues in ${repo}:\n${issueLines}`

  const messageOptions: MessageCreateOptions = {
    content: messageContent,
    allowedMentions: { parse: [] }, // This prevents link previews
  }

  await discordWebhook.send(messageOptions)
}

async function main() {
  const repos = await getRepos()
  const allIssues: {
    [repo: string]: Array<{ issue: Issue; bounty: string | null }>
  } = {}

  for (const repo of repos) {
    console.log(`Checking issues for ${repo}`)
    const recentIssues = await getRecentIssues(repo)
    if (recentIssues.length > 0) {
      const issuesWithBounty = await Promise.all(
        recentIssues.map(async (issue) => ({
          issue,
          bounty: await getIssueBounty(repo, issue),
        })),
      )
      allIssues[repo] = issuesWithBounty
    }
  }

  for (const [repo, issues] of Object.entries(allIssues)) {
    await notifyDiscord(issues, repo)
  }
}

main().catch(console.error)
