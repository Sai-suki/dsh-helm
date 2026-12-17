// Test fixture: sleeps so the runner timeout path can be exercised.
process.stdout.write('SECRET_SLOW_STDOUT\n');
setTimeout(() => {
  process.stdout.write('done\n');
}, 5_000);
