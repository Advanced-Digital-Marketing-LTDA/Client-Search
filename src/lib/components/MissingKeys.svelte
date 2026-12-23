<script lang="ts">
  /** Says which provider keys a search waits for: the one it names, or the one it is shown with. */
  let { names, search = '' }: { names: string[]; search?: string } = $props();
</script>

{#if names.length > 0}<p class="error">{search ? `${search} waits` : 'Waits'} for your {new Intl.ListFormat('en').format(names)} {names.length === 1 ? 'key' : 'keys'}. <a href="/settings/keys">Save your provider keys</a></p>{/if}
