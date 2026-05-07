const app = require('./app');

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Document Search Service listening on port ${PORT}`);
  console.log(`  Postgres: ${process.env.DATABASE_URL}`);
  console.log(`  Redis:    ${process.env.REDIS_URL}`);
});
