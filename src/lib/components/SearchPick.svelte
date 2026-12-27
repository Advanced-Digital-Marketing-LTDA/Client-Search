<script lang="ts">
  /** Narrows a list of businesses to those one search brought. `problem` is the id of what says that it was not understood. */
  let { value, searches, problem }: { value: string; searches: { id: string; name: string }[]; problem?: string | undefined } = $props();
</script>

<label>
  Search
  <select name="search" {value} aria-invalid={problem ? 'true' : undefined} aria-describedby={problem}>
    <option value="">Every search</option>
    {#if value !== '' && !searches.some(search => search.id === value)}<option {value}>A search you no longer have</option>{/if}
    {#each searches as search (search.id)}<option value={search.id}>{search.name}</option>{/each}
  </select>
</label>
