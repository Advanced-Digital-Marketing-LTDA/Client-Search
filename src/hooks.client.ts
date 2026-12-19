import type { HandleClientError } from '@sveltejs/kit/hooks';

export const handleError: HandleClientError = ({ kind, error }) => {
  console.error('Client error', { kind, error });
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : 500;
  return { message: status === 404 ? 'Page not found' : 'Something went wrong', requestId: 'client' };
};
