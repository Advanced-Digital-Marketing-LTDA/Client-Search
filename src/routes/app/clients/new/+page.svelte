<script lang="ts">
  import ClientForm from '#lib/components/ClientForm.svelte';
  let { data, form } = $props();
</script>

<svelte:head><title>New client · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href="/app/clients">Back to your clients</a></p>
  <h1>New client</h1>
  <ClientForm shown={data.clientForm} {form} saveLabel="Save client" />
</main>
