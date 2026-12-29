import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { OAuth2Client } from "google-auth-library";

const dbClient = new DynamoDBClient({ region: "us-east-1" });
const docClient = DynamoDBDocumentClient.from(dbClient);
const oauthClient = new OAuth2Client();

export const handler = async (event) => {
    const corsHeaders = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type,X-Requested-With",
    };

    try {
        const clientId = process.env.GOOGLE_CLIENT_ID;
        const TABLE_NAME = process.env.TABLE_NAME;

        if (!event.body) {
            return {
                statusCode: 400,
                body: JSON.stringify({ error: "Missing body" }),
            };
        }

        if (event.headers['x-requested-with'] !== 'XMLHttpRequest') {
            return {
                statusCode: 400,
                body: JSON.stringify('Invalid request'),
            };
        }
          
        const body = JSON.parse(event.body);
        const { artistName, encoded } = body;

        if (!artistName || !encoded) {
            return {
                statusCode: 400,
                body: JSON.stringify({ error: "Missing artistName or encoded token" }),
            };
        }

        // verifying encoded token is from google and decoding
        const ticket = await oauthClient.verifyIdToken({
            idToken: encoded, 
            audience: clientId,
        });
        
        const payload = ticket.getPayload();
        if (!payload?.sub) throw new Error("Invalid token");
        const userId = payload.sub; // unique id per user

        const searchTerm = artistName.toLowerCase();

        // check the Sync Status in DDB
        const metaResponse = await docClient.send(new GetCommand({
            TableName: TABLE_NAME,
            Key: {
                user_id: userId,
                sk: "meta"
            }
        }));

        const meta = metaResponse.Item;

        // 1. Missing meta record or revoked/expired refresh token -> force re-login
        if (!meta || meta.syncStatus === "AUTH_REQUIRED") {
            return {
                statusCode: 401,
                headers: corsHeaders,
                body: JSON.stringify({ error: "Authentication required. Please log in again." }),
            };
        }

        // 2. Sync currently running -> tell Dashboard to keep polling
        if (meta.syncStatus === "IN_PROGRESS") {
            return { 
                statusCode: 202, 
                headers: corsHeaders,
                body: JSON.stringify({ status: "SYNCING" }) 
            };
        }

        // 3. Check 7-day track TTL validity
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
        const lastSyncedMs = meta.lastSyncedAt ? new Date(meta.lastSyncedAt).getTime() : 0;
        const hasValidCache = Boolean(lastSyncedMs && Date.now() - lastSyncedMs <= SEVEN_DAYS_MS);

        if (meta.syncStatus === "FAILED" && !hasValidCache) {
            return {
                statusCode: 503,
                headers: corsHeaders,
                body: JSON.stringify({
                    error: "YouTube sync failed temporarily. Please sign in again to retry.",
                }),
            };
        }

        if (!hasValidCache) {
            return {
                statusCode: 401,
                headers: corsHeaders,
                body: JSON.stringify({ error: "Library cache expired. Please log in again." }),
            };
        }

        // paginate through the user's entire track library
        let allTracks = [];
        let lastEvaluatedKey = undefined;

        do {
            const queryResponse = await docClient.send(new QueryCommand({
                TableName: TABLE_NAME,
                KeyConditionExpression: "user_id = :uid AND begins_with(sk, :prefix)",
                ExpressionAttributeValues: {
                    ":uid": userId,
                    ":prefix": "track#"
                },
                ExclusiveStartKey: lastEvaluatedKey
            }));

            if (queryResponse.Items) {
                allTracks.push(...queryResponse.Items);
            }
            
            lastEvaluatedKey = queryResponse.LastEvaluatedKey;
        } while (lastEvaluatedKey); 

        // filter the library in memory based on the artistName
        const cleanResults = allTracks.reduce((acc, song) => {
            const titleLower = song.title?.toLowerCase() || "";
            const channelNameLower = song.artist?.toLowerCase() || ""; 

            if (titleLower.includes(searchTerm) || channelNameLower.includes(searchTerm)) {
                acc.push({
                    title: song.title || "No Title",
                    playlistTitle: song.playlistTitle || "Unknown Playlist", 
                    youtubeId: song.youtubeId,
                    thumbnailUrl: song.thumbnailUrl
                });
            } 
            return acc;
        }, []);

        return {
            statusCode: 200,
            headers: corsHeaders,
            body: JSON.stringify({
                songs: cleanResults,
                stale: meta.syncStatus === "FAILED",
            })
        };

    } catch (error) {
        console.error("Search error:", error);
        return { 
            statusCode: 500, 
            headers: corsHeaders,
            body: JSON.stringify({ error: "Internal Server Error or Invalid Token" }) 
        };
    }
};