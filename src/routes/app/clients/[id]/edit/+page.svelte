<script lang="ts">
  import { page } from '$app/state';
  import { resolve } from '$app/paths';
  import ClientForm from '#lib/components/ClientForm.svelte';
  let { data, form } = $props();
  const { name } = $derived(data.clientForm.values);
</script>

<svelte:head><title>Edit {name} · ClientSearch</title></svelte:head>

<main class="medium">
  <p><a href={resolve('/app/clients/[id]', { id: page.params.id! })}>Back to the tasks of {name}</a></p>
  <h1>Edit {name}</h1>
  <ClientForm shown={data.clientForm} {form} saveLabel="Save changes" />
</main>
