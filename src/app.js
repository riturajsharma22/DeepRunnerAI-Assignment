require('dotenv').config();

const express = require('express');
const { rateLimiter } = require('./middleware/rateLimiter');
const documentsRouter = require('./routes/documents');
const searchRouter = require('./routes/search');
const healthRouter = require('./routes/health');
const benchmarkRouter = require('./routes/benchmark');

const app = express();

app.use(express.json());
app.use(rateLimiter);

app.use('/documents', documentsRouter);
app.use('/search', searchRouter);
app.use('/health', healthRouter);
app.use('/benchmark', benchmarkRouter);

app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;
