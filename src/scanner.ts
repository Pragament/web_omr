export class ScannerError extends Error {
  status: number;
  constructor(status: number) {
    super('Scanner request failed (HTTP ' + status + ').');
    this.status = status;
  }
}

type Request = (path: string, init?: RequestInit) => Promise<unknown>;

// The scanner forgets its jobs when it restarts, so a job it cannot find is already deleted
export async function deleteScan(request: Request, job: string) {
  try {
    await request('/jobs/' + job, { method: 'DELETE' });
  } catch (error) {
    if (!(error instanceof ScannerError && error.status === 404)) throw error;
  }
}
