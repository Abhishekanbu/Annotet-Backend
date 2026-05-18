"""Dynatrace SQL Adapter - Query dt_logs and dt_metrics tables"""
from typing import Dict, Optional
from api.schema import APIResponseModel, IssuesCountNGroup
from api.db_pool import DatabasePool
from psycopg2.extras import RealDictCursor
import logging

logger = logging.getLogger(__name__)


class DynatraceAdapter:
    """Simple adapter for Dynatrace logs and metrics"""
    
    def __init__(self):
        """Initialize adapter - pool will be accessed when needed"""
        pass
    
    def _get_connection(self):
        """Get database connection from pool"""
        pool = DatabasePool.get_instance()
        return pool.get_connection()
    
    def _return_connection(self, conn):
        """Return connection to pool"""
        pool = DatabasePool.get_instance()
        pool.return_connection(conn)
    
    def query_logs(self, service_name: Optional[str] = None, log_level: Optional[str] = None, limit: int = 100) -> APIResponseModel:
        """Query Dynatrace logs"""
        try:
            pool = DatabasePool.get_instance()
            
            with pool.get_connection() as conn:
                cursor = conn.cursor(cursor_factory=RealDictCursor)
                
                query = "SELECT * FROM dt_logs WHERE 1=1"
                params = []
                
                if service_name:
                    query += " AND service_name ILIKE %s"
                    params.append(f"%{service_name}%")
                
                if log_level:
                    query += " AND log_level = %s"
                    params.append(log_level.upper())
                
                query += f" ORDER BY timestamp DESC LIMIT {limit}"
                
                cursor.execute(query, params)
                logs = cursor.fetchall()
                cursor.close()
            
            # Convert to table format for chart visualization
            headers = list(logs[0].keys()) if logs else []
            rows = [dict(log) for log in logs]
            
            return APIResponseModel(
                status='success',
                projectName_fromUser=service_name or 'all',
                projectsData={
                    'format': 'table',
                    'headers': headers,
                    'rows': rows
                },
                totalProjectCount=len(logs),
                issueCount=IssuesCountNGroup(
                    total_count_dict={'total_logs': len(logs)},
                    project_level_counts={}
                )
            )
        except Exception as e:
            logger.error(f"Error querying Dynatrace logs: {e}")
            return APIResponseModel(
                status='error',
                projectName_fromUser=service_name or 'all',
                errorMsg=str(e),
                totalProjectCount=0
            )
    
    def query_metrics(self, service_name: Optional[str] = None, metric_name: Optional[str] = None, limit: int = 100) -> APIResponseModel:
        """Query Dynatrace metrics"""
        try:
            pool = DatabasePool.get_instance()
            
            with pool.get_connection() as conn:
                cursor = conn.cursor(cursor_factory=RealDictCursor)
                
                query = "SELECT * FROM dt_metrics WHERE 1=1"
                params = []
                
                if service_name:
                    query += " AND service_name ILIKE %s"
                    params.append(f"%{service_name}%")
                
                if metric_name:
                    query += " AND metric_name = %s"
                    params.append(metric_name)
                
                query += f" ORDER BY timestamp DESC LIMIT {limit}"
                
                cursor.execute(query, params)
                metrics = cursor.fetchall()
                cursor.close()
            
            # Convert to table format for chart visualization
            headers = list(metrics[0].keys()) if metrics else []
            rows = [dict(metric) for metric in metrics]
            
            return APIResponseModel(
                status='success',
                projectName_fromUser=service_name or 'all',
                projectsData={
                    'format': 'table',
                    'headers': headers,
                    'rows': rows
                },
                totalProjectCount=len(metrics),
                issueCount=IssuesCountNGroup(
                    total_count_dict={'total_metrics': len(metrics)},
                    project_level_counts={}
                )
            )
        except Exception as e:
            logger.error(f"Error querying Dynatrace metrics: {e}")
            return APIResponseModel(
                status='error',
                projectName_fromUser=service_name or 'all',
                errorMsg=str(e),
                totalProjectCount=0
            )
