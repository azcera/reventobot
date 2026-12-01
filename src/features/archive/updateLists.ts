import {
	ChannelType,
	ComponentType,
	Guild,
	MessageFlags,
	type APIMessageComponent,
	type Message,
	type TextChannel
} from 'discord.js'
import { catalog, store as dashboard } from '../../dashboard/store'
import { isMembershipMessage } from '../../services/familyMembership'
import { getError } from '../../utils/errors'
import { getUnusedArchiveLists } from './archiveCleanupInteractions'
import { getArchivesLists } from './archivesList'
import {
	getUnansweredList,
	invalidateUnanswered
} from './archiveUnansweredList'
import pool = require('../../services/database')
require('dotenv').config()

/**
 * Отправляет или изменяет сообщение в панель управления
 * @param {Guild} guild
 */
const updates = new WeakMap<Guild, { pending: Promise<void>; rerun: boolean }>()
const reconciledChannels = new WeakSet<TextChannel>()

function listSignature(components: APIMessageComponent[]) {
	// Discord adds component IDs and default fields to messages fetched from history.
	return JSON.stringify(components, (key, value) => {
		if (
			key === 'id' ||
			((key === 'accent_color' || key === 'emoji') && value === null) ||
			(key === 'spoiler' && value === false) ||
			(key === 'divider' && value === true) ||
			(key === 'spacing' && value === 1)
		)
			return undefined
		if (value?.type && !Array.isArray(value)) {
			return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
		}
		return value
	})
}

function messageSignature(message: Message) {
	if (message.components.length !== 1 || message.components[0].type !== ComponentType.Container)
		return undefined
	return listSignature(message.components.map(component => component.toJSON()))
}

function isOldArchivePage(message: Message, titles: { archives: string[]; unanswered: string[]; empty: string[] }) {
	const [container] = message.components
	if (message.components.length !== 1 || container.type !== ComponentType.Container)
		return false
	const [title, separator, body] = container.toJSON().components
	if (title?.type !== ComponentType.TextDisplay) return false
	if (separator?.type === ComponentType.ActionRow) {
		return /^# Неиспользуемые архивные ветки — \d+\n/.test(title.content) &&
			separator.components.some(component => component.type === ComponentType.Button &&
				'custom_id' in component && /^archive_cleanup_open_\d+$/.test(component.custom_id))
	}
	if (separator?.type !== ComponentType.Separator) return false
	if (titles.archives.includes(title.content)) {
		return !body || (body.type === ComponentType.TextDisplay && /^## <@&\d+>\n/.test(body.content))
	}
	return titles.unanswered.includes(title.content) &&
		container.components.length === 3 && body?.type === ComponentType.TextDisplay &&
		(titles.empty.includes(body.content) || /^\d+\. <#\d+>(?:\n\d+\. <#\d+>)*$/.test(body.content))
}

async function updateLists(guild: Guild) {
	const previous = updates.get(guild)
	if (previous) {
		previous.rerun = true
		return previous.pending
	}
	const state = { pending: Promise.resolve(), rerun: false }
	updates.set(guild, state)
	state.pending = (async () => {
		try {
			do {
				state.rerun = false
				await refreshLists(guild)
			} while (state.rerun)
		} finally {
			updates.delete(guild)
		}
	})()
	return state.pending
}

async function refreshLists(guild: Guild) {
	if (
		[
			'PARENT_CHANNEL_ID',
			'ARCHIVE_SETTINGS_CHANNEL',
			'AUTO_ROLE',
			'ARCHIVE_GROUP_ROLES'
		].some(key => !dashboard.getSetting(key).trim())
	) {
		console.warn(
			'⚠️ Обновление списков архивов пропущено: заполните настройки архивов в дашборде.'
		)
		return
	}
	const pages = [
		{ type: 'unused', items: await getUnusedArchiveLists(guild) },
		{ type: 'all', items: (await getArchivesLists(guild))?.parts || [] },
		{ type: 'unanswered', items: (await getUnansweredList(guild)) || [] }
	] as const
	const containers = pages.flatMap(({ type, items }) =>
		items.map((container, index) => ({ type, part: index + 1, container }))
	)
	if (containers.length < 1)
		return console.error('❌ Ошибка обновления архивных списков: списки пусты')

	const adminChannel =
		guild.channels.cache.get(
			dashboard.getSetting('ARCHIVE_SETTINGS_CHANNEL')
		) ||
		(await guild.channels.fetch(
			dashboard.getSetting('ARCHIVE_SETTINGS_CHANNEL')
		))

	if (
		!adminChannel ||
		(adminChannel && adminChannel.type != ChannelType.GuildText)
	) {
		return console.error(
			'❌ Канал архивных списков не настроен или отсутствует'
		)
	}

	const { rows } = await pool.query<{
		message_id: string
		type: string
		part: number
		channel_id: string | null
	}>(
		`
		SELECT message_id, type, part, channel_id FROM settings_archive_messages
		WHERE (guild_id = $1 AND channel_id = $2) OR (guild_id IS NULL AND channel_id IS NULL AND type IN ('all', 'unanswered'))
		ORDER BY message_id`,
		[guild.id, adminChannel.id]
	)
	const registry = new Map(rows.map(row => [row.message_id, row]))
	const existing = new Map<string, Message>()
	const reconcile = !reconciledChannels.has(adminChannel)
	const pageSignatures = containers.map(page => listSignature([page.container.toJSON()]))
	const ownsMessage = (message: Message) =>
		message.author.id === guild.client.user.id &&
		!message.webhookId &&
		!isMembershipMessage(message)
	const register = async (
		message: Message,
		{ type, part }: Pick<(typeof containers)[number], 'type' | 'part'>
	) => {
		await pool.query(
			`INSERT INTO settings_archive_messages (message_id, discord_timestamp, type, part, guild_id, channel_id)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (message_id) DO UPDATE SET type = EXCLUDED.type, part = EXCLUDED.part,
				guild_id = EXCLUDED.guild_id, channel_id = EXCLUDED.channel_id`,
			[message.id, message.createdTimestamp, type, part, guild.id, adminChannel.id]
		)
	}
	const unregister = async (id: string) => {
		await pool.query(
			'DELETE FROM settings_archive_messages WHERE message_id = $1', [id]
		)
	}
	for (const row of rows) {
		const message = await adminChannel.messages
			.fetch({ message: row.message_id, force: true, cache: false })
			.catch(error => {
				if (Number(getError(error).code) === 10008) return null
				throw error
			})
		if (message && ownsMessage(message)) existing.set(message.id, message)
		else if (message || row.channel_id) await unregister(row.message_id)
	}

	if (reconcile) {
		// The previous publisher could leave pages in Discord without registry rows.
		const signatures = new Set(pageSignatures)
		for (const message of existing.values()) {
			const signature = messageSignature(message)
			if (signature) signatures.add(signature)
		}
		const texts = (key: string) => [dashboard.text(key), catalog[key].default].filter(
			(value): value is string => typeof value === 'string'
		)
		const titles = {
			archives: texts('archives.1'),
			unanswered: texts('unanswered.1'),
			empty: texts('unanswered.empty')
		}
		let before: string | undefined
		for (;;) {
			const messages = await adminChannel.messages.fetch({ limit: 100, before, cache: false })
			for (const message of messages.values()) {
				if (existing.has(message.id) || !ownsMessage(message)) continue
				const signature = messageSignature(message)
				if ((signature && signatures.has(signature)) || isOldArchivePage(message, titles))
					existing.set(message.id, message)
			}
			if (messages.size < 100) break
			before = messages.last()!.id
		}
	}

	// Discord keeps edited messages in their original positions.
	const ordered = [...existing.values()].sort((a, b) =>
		a.createdTimestamp - b.createdTimestamp ||
		a.id.length - b.id.length || a.id.localeCompare(b.id)
	)
	for (const [index, page] of containers.entries()) {
		const { type, part, container } = page
		const previous = ordered[index]
		if (previous) {
			const row = registry.get(previous.id)
			if (row?.channel_id !== adminChannel.id || row.type !== type || row.part !== part)
				await register(previous, page)
			if (messageSignature(previous) !== pageSignatures[index]) {
				await previous.edit({
					components: [container],
					allowedMentions: { parse: [] }
				})
			}
			continue
		}
		const message = await adminChannel.send({
			components: [container],
			flags: MessageFlags.IsComponentsV2 | MessageFlags.SuppressNotifications,
			allowedMentions: { parse: [] }
		})
		try {
			await register(message, { type, part })
		} catch (error) {
			await message.delete().catch(console.error)
			throw error
		}
	}
	for (const message of ordered.slice(containers.length)) {
		await message.delete()
		if (registry.has(message.id)) await unregister(message.id)
	}
	reconciledChannels.add(adminChannel)
}

const scheduled = new WeakMap<Guild, ReturnType<typeof setTimeout>>()
function scheduleArchiveListRefresh(guild: Guild, threadId: string) {
	invalidateUnanswered(guild, threadId)
	if (scheduled.has(guild)) return
	const timer = setTimeout(() => {
		scheduled.delete(guild)
		void updateLists(guild).catch(error =>
			console.error('[Archives refresh]', error)
		)
	}, 3000)
	timer.unref()
	scheduled.set(guild, timer)
}

export { scheduleArchiveListRefresh, updateLists }
