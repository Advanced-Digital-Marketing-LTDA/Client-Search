<script lang="ts">
  /** The error a form sent without leaving its page came back with, or null. */
  let { error }: { error: App.Error | null } = $props();
</script>

{#if error}<p class="error" role="alert">{error.message}. Nothing you typed was lost, so try again. Reference: <code>{error.requestId}</code></p>{/if}
