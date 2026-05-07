# Experience Showcase

---

## Relevant Past Projects

During my recent role, I worked on building scalable domain-specific RAG (Retrieval-Augmented Generation) chatbot systems for multiple clients. The main goal was to allow users to query large knowledge bases containing PDFs, structured documents, and enterprise content using natural language.

My primary responsibility was designing and implementing the retrieval pipeline. I worked on:

* document ingestion pipelines
* semantic chunking strategies
* embedding generation
* vector database integration using Weaviate
* hybrid retrieval using semantic search and keyword search
* metadata filtering and query routing

The backend was built using FastAPI and deployed as containerized services using Docker. The system supported different query types such as timestamp-based retrieval, article retrieval, and domain-specific search. We also implemented retrieval optimizations such as metadata-aware filtering and hybrid search to improve response relevance and reduce hallucination.

In another internship project, I worked on a multi-agent AI system where different agents handled specialized tasks. My contribution focused on building and integrating one of the workflow nodes with the larger orchestration pipeline.

Tech stack:

* Python
* FastAPI
* Docker
* Weaviate
* OpenAI APIs
* Redis
* PostgreSQL
* LangChain / LangGraph concepts

---

## Technical Challenges Overcome

One major technical challenge I faced was improving retrieval quality in the RAG pipeline when dealing with large and noisy document collections.

Initially, retrieval performance degraded because large chunks reduced retrieval precision, while very small chunks lost context. Queries involving timestamps, specific sections, or domain-specific terminology often retrieved partially relevant information.

To solve this, I redesigned the retrieval pipeline by:

* introducing hybrid search combining BM25 and semantic embeddings
* adding metadata filtering before retrieval
* implementing query intent detection and routing
* improving chunking with overlap and hierarchical context preservation

I also introduced specialized retrieval flows for timestamp queries and structured article retrieval. This significantly improved retrieval relevance and reduced hallucinated answers from the LLM.

Another challenge was deployment reliability and API latency. I optimized the backend by adding async request handling, validation layers, and caching strategies to reduce unnecessary LLM calls and improve responsiveness.

---

## System Design Experience

I designed a scalable RAG-based chatbot architecture that handled ingestion, retrieval, and response generation across large enterprise knowledge bases.

The architecture followed a modular design:

```text
User Query
    ↓
FastAPI API Layer
    ↓
Validation + Query Parsing
    ↓
Intent Detection + Query Routing
    ↓
Hybrid Retrieval (Weaviate)
    ↓
Metadata Filtering + Context Builder
    ↓
LLM Response Generation
    ↓
Final Response
```

The system was designed as stateless API services to support horizontal scaling. We used Docker-based deployments and separated the API layer from the vector database infrastructure. For retrieval, I used hybrid search combining semantic vector similarity and keyword-based BM25 retrieval to balance precision and semantic understanding.

I also designed ingestion pipelines that handled PDFs, structured text, and metadata extraction before generating embeddings and storing them in the vector database.

Some of the key trade-offs included:

* balancing chunk size vs retrieval precision
* reducing top-k retrieval to optimize latency and token cost
* deciding between real-time retrieval vs preprocessed offline indexing
* choosing hybrid search over pure semantic retrieval to improve keyword-sensitive queries

---

## Critical Production Incident

While working on a RAG-based document chatbot project, I faced an issue where the system suddenly started returning irrelevant answers for multiple uploaded PDFs. Users reported that the chatbot was responding with unrelated information even though the documents contained the correct answers.

I investigated the retrieval pipeline first by checking embedding generation, vector storage, and similarity search outputs. After debugging, I found that embeddings from newly uploaded documents were being appended incorrectly into the same vector index without proper document-level isolation. As a result, retrieval queries were pulling chunks from unrelated documents, which confused the LLM during answer generation.

To resolve the issue, I restructured the indexing pipeline to maintain separate metadata and namespaces for each uploaded document session. I also added validation checks during ingestion and improved logging around retrieval outputs so incorrect chunk retrieval could be detected earlier. After the fix, retrieval accuracy improved significantly and cross-document contamination issues were eliminated.

To prevent similar problems in the future, I added:

* Metadata-based filtering during retrieval
* Better observability logs for retrieved chunks
* Automated testing for multi-document upload scenarios
* Validation checks before inserting embeddings into the vector database

This incident taught me the importance of isolation, observability, and testing in systems that combine retrieval infrastructure with LLM-based applications.


---

## What I Would Do Differently

One thing I would improve in hindsight is adding a reranking layer earlier in the project.

Initially, the system relied mostly on hybrid retrieval from the vector database. While this worked reasonably well, some relevant chunks occasionally appeared lower in the retrieval ranking, which reduced final answer quality.

Later, I realized that adding a cross-encoder reranker on the top retrieved chunks could significantly improve precision before passing context to the LLM.

I also learned the importance of strong evaluation pipelines for RAG systems. Earlier in the project, retrieval quality was measured manually. If redesigning the system today, I would introduce automated RAG evaluation metrics such as context precision, faithfulness, answer relevance, and retrieval latency much earlier in development.

---

## Why This Role / This Problem Space

I enjoy working on AI systems that combine machine learning, backend engineering, and scalable retrieval infrastructure. What particularly interests me about search and RAG systems is that they require solving both ML and systems engineering problems simultaneously.

I find problems around retrieval quality, latency optimization, distributed search, indexing strategies, and scalable inference especially interesting because they directly impact real-world user experience.

Through my projects, I realized that building production AI systems is not only about training models but also about designing reliable pipelines, efficient retrieval systems, observability, and scalable infrastructure. That combination of AI engineering and backend system design is the area I want to continue growing in professionally.
