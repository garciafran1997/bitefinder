import type { ArchFingerprint } from './BiteIntelligence';

/**
 * BiteKnowledgeBase - IndexedDB Storage for Dental Occlusions
 */

export interface KnowledgeEntry {
    id: string; // The result of generateKnowledgeKey
    upperFingerprint: ArchFingerprint;
    lowerFingerprint: ArchFingerprint;
    solution: {
        transformMatrix: number[];
        occlusionOffset: { x: number; y: number; z: number };
        occlusionRotation: { x: number; y: number; z: number; order: string };
    };
    metadata: {
        timestamp: number;
        verified: boolean;
        solveTimeMs: number;
    };
}

const DB_NAME = 'BiteIntelligenceDB';
const STORE_NAME = 'occlusions';
const DB_VERSION = 1;

class BiteKnowledgeBase {
    private db: IDBDatabase | null = null;

    async init(): Promise<void> {
        if (this.db) return;

        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onupgradeneeded = (event) => {
                const db = (event.target as IDBOpenDBRequest).result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                }
            };

            request.onsuccess = (event) => {
                this.db = (event.target as IDBOpenDBRequest).result;
                resolve();
            };

            request.onerror = (event) => {
                reject((event.target as IDBOpenDBRequest).error);
            };
        });
    }

    async saveOcclusion(entry: KnowledgeEntry): Promise<void> {
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db!.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.put(entry);

            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
    }

    async getOcclusion(id: string): Promise<KnowledgeEntry | null> {
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db!.transaction([STORE_NAME], 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.get(id);

            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error);
        });
    }

    async getAllEntries(): Promise<KnowledgeEntry[]> {
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db!.transaction([STORE_NAME], 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.getAll();

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async deleteOcclusion(id: string): Promise<void> {
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db!.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.delete(id);

            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
    }
}

export const knowledgeBase = new BiteKnowledgeBase();
