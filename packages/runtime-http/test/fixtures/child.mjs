process.on('message', ({ id, job }) => {
  if (job.input === 'crash') process.exit(23);
  if (job.input === 'hang') return;
  if (job.input === 'malformed') process.send(null);
  const result = {
    status: 'ok', outcome: 'success', data: { pid: process.pid, env: process.env, connector: job.connection.connector_id },
    error: null, fields: {}, warnings: [], cache: null,
    source: { connection_id: job.connection.id, connection_label: job.connection.label, capability_id: job.capability.id, support: job.capability.support },
    data_time: new Date().toISOString(), queried_at: new Date().toISOString(),
  };
  if (job.input === 'missing-fields') delete result.fields;
  if (job.input === 'inconsistent-status') result.status = 'forbidden';
  if (job.input === 'invalid-error') { process.send({ id, error: 'private worker error' }); return; }
  if (job.input === 'wait') setTimeout(() => process.send({ id, result }), 100);
  else process.send({ id, result });
});
process.on('disconnect', () => process.exit(0));
