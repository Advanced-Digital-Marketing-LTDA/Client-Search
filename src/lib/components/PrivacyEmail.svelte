<script lang="ts">
  /** The privacy contact as a mail link, or the page's note while the address is not filled in yet. */
  let { address, text }: { address: string | null; text: string } = $props();
</script>

{#if address === null}{text}{:else}<a href="mailto:{address}">{address}</a>{/if}
